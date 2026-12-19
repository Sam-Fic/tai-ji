# 设计文档（四件事，一件不多）

> [SUPERSEDED-by-ADR-0209] 2026-12-02 用户裁决「文件即日志」（ADR-0209，见 docs/adr/decisions.md）后，本文件描述的 runtime 日志副本与身份绑定架构整体退役，现行设计以 docs/chat-log-filelog/design.md 为准；本文件保留为方案 A 的设计快照，文内行号与机制描述是编辑时点锚点，一律不作现状引用。

## 背景与目标

问题：taiji 对话流在回合进行中出现「正文与过程卡整段重放、轮头 token 翻倍」（事故 `01a22231`，签名 `2×4133+338=8604`）。近因是 live 消息缺文件侧身份、用 `status==='streaming'` 猜「未落盘」；架构根因是 live 分区与磁盘基线双表示之间没有共享身份与顺序水位，只能靠启发式拼接（`mergeBaselineWithLive` 的身份集 / user 文本多重集 / 尾部保护段），每加一条启发式多一个兄弟症状（seq-gap 回放 `ABC→ABCABC` 是第二条）。
给谁用：所有看到对话流的用户（桌面壳、mobile 壳、btw 线）。
为什么现在做：用户裁决从根源修复、允许重构乃至重写、不考虑预算；架构方向已定为「单一有序日志 + 唯一身份 + 水位，快照与帧同源，永不合并」；性能与字节流设计已批准进入实现（`sources.md` §2、§3）。
本设计把那条方向落成可核实的契约：runtime 为每个 session 持有一条有序事实日志（记录带 seq 与 key，pi 会话文件只作冷启动种子与导出格式），快照从同一条日志切（前缀折叠 + 水位 W + W 时刻在飞块全量体），消费方 = 快照 + 本地 seq 大于 W 的记录，三处启发式合并整体删除；delta 不进日志、按偏移幂等；性能按 `streaming-perf-design.md` §2～§7 落地（批 / 偏移 / 分块链表 / 思考链推进度拉正文 / ack 合并 / GPU 条目待采样验证）。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 对话流在任意重同步（切回 / 重连 / 撤回 / seq 回拉 / 重启）后不出现重复消息、不丢在飞消息；usage / 思考 / 工具 / 过程卡计数恰好一次 | 「看看截图里面，是 #01a22231-d95f-761c-9fd3-248b30b31dd7 这个会话，为什么里面有重复的两段消息 text ？这个问题你看看之前的commit，应该修复过好几次了，但是还是没有彻底解决。详细分析下原因。」 | 机制：「彻底解决」= 删除合并启发式，不换判据；三处脱敏 fixture 复现 + 性质测试 + 真机切回 / 重连 case | T1, T2, C1, C2, C3, C4, S1, S2 | `rootcause-review.md` §5 八条不变量；`adversarial-review-k3.md` §3 复现输出（8604 签名、`ABC→ABCABC`） |
| G2 | 从架构根因修复：单一有序日志 + 唯一身份 + 水位，快照与帧同源，永不合并；允许重构 | 「你说的并不是事实，因为每次让 agent 分析修复，每次都说已经修复了，你如何保证你的这次一定是真的修复了根因？派 k3.1-pro subagent 对你的分析进行对抗式审查。要求从根源上进行修复，不考虑预算，有无限 token，可以允许进行重构，甚至全部推翻进行重写，力求整体架构上要解决这个问题。」 | 机制：日志落 runtime 进程（方案对比选定），`mergeBaselineWithLive` / user 文本多重集 / status 保护段整体退役 | C5, R1, R2, C4 | `sources.md` §3 摘录「统一方案一句话」；`rootcause-review.md` §5 方案 A |
| G3 | 不走双日志补身份（B 族）与 `textFinalized` 判据路线 | 「为什么不穷举所有可能的情况，难道没有一种可以收口统一所有场景的方案吗？这种有序+消息唯一性的方案，在计算机软件中比比皆是吧」 | 显式取舍：两路线列为已否决候选，不作推荐项（见方案对比与显式不做）；`textFinalized` 不参与任何身份 / 合并判定由 C5 静态扫描锁定 | C5 | `sources.md` §2 裁决记录第 3、4 行 |
| G4 | 在保证顺序与唯一性的前提下优化前后端性能；思考链按字节流处理 | 「不急，继续分析，这种方案有没有性能问题，面对字节流式信息如何处理，比如思考链，有没有办法在保证顺序和唯一性的前提下，优化前后端性能」 | 机制：日志只记事实记录、delta 不进日志；event-loop 拍批 + 偏移幂等 + 分块链表；思考链流式期只推进度、点开才拉正文、`thinking_end` 权威推送；ack 驱动合并 | P1, P2, P4, K1 | `streaming-perf-design.md` §0～§3、§7 |
| G5 | 同时降低 CPU 与 GPU 负担 | 「同时降低 cpu 和 gpu 负担」 | 机制（CPU）：响应式触发每批一次、思考链不进 markdown 管线；简化实现 + 代价（GPU）：四条 GPU 条目列为「待真机采样验证」非功能项，验收锚指向 `scripts/render-sampling/`（` docs/testing/render-sampling.md`） | P1, G1, G2, G3 | `streaming-perf-design.md` §5～§6；改造前采样基线文件 ` docs/chat-log/baseline/perf-before.json`、` docs/chat-log/baseline/gpu-before-dom.json`（GPU 枝开工前采集入库，case 引用同一文件） |
| G6 | 对话流可显示的一切内容（pi 文件记录种类 + taiji 自产内容 + 状态主题派生行）逐类登记，完备性可机器检查；「export(log) ≡ 文件重放（显式排除项外）」 | 「pi 的会话文件只是冷启动的种子和导出格式，不参与实时态。」（`sources.md` §3 摘录；裁决记录第 4 行同义） | 机制：记录种类登记表 + 对话流可显示内容对账表（`api.md`「存储」节）+ 机检脚本 + 真机导出对照 | R1, R2, R3 | `upstream-facts.md` §2「RPC 事件类型全集」行；`api.md` 记录种类登记表与对账表 |
| G7 | 零定时器：一切节拍事件驱动（pipe 分块 / WS 到达 / rAF 帧时钟 / ack） | 「所有节拍都是事件驱动（pipe 分块 / WS 消息到达 / rAF 帧时钟 / ack 驱动的合并），不引入任何定时器（符合 ADR-0190 禁令；rAF 是渲染帧时钟，非判死定时器，项目已用）。」（`streaming-perf-design.md` §0 第 4 条，已批准） | 机制：静态扫描零命中；批大小由 pipe 分块决定 | C5 | `streaming-perf-design.md` §0 第 4 条；AGENTS.md「时间阈值判死/等待机制禁令」（ADR-0190） |
| G8 | 走 tree-plant 技能设计与实现（full 流程） | 「可以，走 tree plant 技能开始设计和实现」 | 机制：本目录四文档 + `.tree-plant/chat-log.json`（chain=full） | T1, T2, C1, C2, C3, C4, C5, C6, C7, C8, C9, R1, R2, R3, I1, I2, I3, P1, P2, P4, S1, S2, S3, S4, S5, G1, G2, G3, K1 | `sources.md` §2 裁决记录末两行 |
| G9 | 对话流能显示的一切内容纳入统一日志体系：每类内容有登记归类（记录 / 状态主题 / UI 本地态 / 由记录派生），taiji 自产提示行升级为日志记录，快照与重同步后按归类可得 | 「理论上所有对话流会显示的内容，都要纳入」 | 机制：`api.md`「对话流可显示内容对账表」逐类登记（枚举基线 = packages/ui/src/features/chat/ChatView.vue 的 kind 全集 + renderer 拼接项）+ 机检 `--display-surface`；新增 `notice` / `turn_complete` / `file_changes` / `bash_start` 记录；纯 UI 本地态显式登记不进日志 | R2, R3, T1, T2, R1 | `api.md` 对账表（31 行）；packages/ui/src/features/chat/ 24 组件枚举 |

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 删除生产代码：packages/core/src/domain/chat/store.ts:161-316（`mergeBaselineWithLive` 含 user 文本多重集与尾部保护段）、`:761-790`（`reconcileHistory` 合并分支）；消费方投影在快照到达时整体替换（锚后段）：packages/core/src/domain/chat/store.ts:781-786；message-bus ring 不再作为 chat 事实记录的回放源：packages/runtime/src/services/message-bus/message-bus.ts:166-190 |
| ② 有没有并发或共享状态？ | 有 | per-session 订阅状态与 seq 基线：packages/core/src/coordination/subscription-state.ts:46-59；bus seq 分配与 ring：packages/runtime/src/services/message-bus/message-bus.ts:497-507；pi 子进程事件与 RPC 回复竞态（切入链步 9′ 历史拉取与 switchSession 并行）：packages/core/src/domain/session/use-session.ts:399-411；LRU 驱逐与重订阅：packages/core/src/domain/chat/useChat.ts:1587-1642 |
| ③ 有没有不可信输入或外部进程输出？ | 有 | pi 子进程 stdout 事件（`message_end` 畸形防线）：packages/runtime/src/infra/pi/event-adapter.ts:1229-1245；extension 第三方代码直写 custom entry 经 `entry_appended`：packages/runtime/src/infra/pi/event-adapter.ts:1557-1561；`message_start` 超范围字段：packages/runtime/src/infra/pi/event-adapter.ts:1106-1114 |

流程装配：①②③ 全有 → full 流程（与 `.tree-plant/chat-log.json` 的 `chain: "full"` 一致）。card-01（开关在途）、card-03（竞态）、card-04（注入与伪造）三份清单在修剪轮必查。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 回合进行中切到别的 session 再切回，正文与过程卡不重放、不丢在飞消息 | 界面 | T1 |
| WS 重连 / runtime 重启后对话流不重复、`isGenerating` 状态正确 | 界面 | T2 |
| 撤回消息后刷新的对话流无重复、撤回点之后消失 | 界面 | S1 |
| 轮头「已生成 N tokens · 思考 ×n · 工具 ×m」计数恰好一次（事故值 8604 → 4471） | 界面 | T1, C1 |
| 同一气泡内正文不重复（`ABCABC` → `ABC`） | 界面 | C2 |
| 流式中思考链只显示折叠卡 + 进度 chip；点开后出现正文；结束后折叠卡含全文可展开 | 界面 | P4 |
| 正文流式逐帧可见（批处理下可跳字，不卡顿、不回退、不闪） | 界面 | P1；人工验收点：对照改造前后采样截图（` docs/chat-log/baseline/perf-before.json` 与枝内 `perf-after.json`）与录屏，确认无视觉回退 |
| 切回 / 重连首屏延迟不劣于改造前 | 性能 | P1 |
| 过程卡窗口两侧渐隐视觉不变（`mask-image` 改覆盖层） | 界面 | G1；人工验收点：对照 ` docs/chat-log/baseline/gpu-before-dom.json` 的截图基线逐像素核对渐隐区域 |
| 错误回合：错误以 assistant 消息呈现、`isGenerating` 复位（现状保持） | 界面 | C6 |
| Trace 视图 / 撤回 / fork 对 live 消息仍可用（live 消息 `piEntryId` 回填） | 界面 | I1, S1 |
| 重同步入口诊断记录（callsite、水位、前后计数，不记正文） | 命令输出（runtime 日志） | S5 |
| mobile 壳动作通知行（六类）断线重连后仍在、不重复（经 `notice.append` 记录化） | 界面（mobile 壳） | 人工验收点：mobile 壳断线重连后动作通知行仍在（本期无 mobile 真机 case，R2 静态对账覆盖其归类） |
| taiji 自产提示行（停止 / 截断 / stream_warn / 崩溃恢复横幅 / skill 注入 / fork 反馈）切回与重连后仍在、不重复 | 界面 | R3, T2 |
| bash 执行行 / 变更集卡 / 完成通知折叠行 / 模型切换行 / 压缩行 / 交接指令行 / 子代理定向气泡在重同步后与文件重放一致 | 界面 | R1, R3 |

### 方案对比

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| A（推荐）日志放 runtime 进程：新模块 `packages/runtime/src/services/session-log/`（每 session 一条 `SessionLog`） | 事实记录 = runtime 翻译 pi 事件 / RPC 回复得到的帧，追加进日志时由 message-bus 同一 `seqCounter` 分配 seq（记录入日志、不入 ring；delta / progress 仍为 transient 不分配 seq， packages/runtime/src/services/message-bus/message-bus.ts:166-230）。快照通道复用 `session.history` RPC：reply 新增 `watermark`（W）/ `epoch` / `anchorEntryId` / `inflight`，`messages` 由 `fold(log[anchor..W])` 产生（折叠器 = core `apply-entry` 群，runtime 已经 import， packages/runtime/src/infra/pi/message-converter.ts:33）；`session.subscribe(fromSeq=W)` 返回 seq 大于 W 的记录。批 / 合并 / 按需订阅落在 runtime transport 出站层（bus publish 之后、per-connection WS 分帧之前， packages/runtime/src/transport/session-message-handler.ts:970-1012 所在层）：每 event-loop 拍把已可读的全部记录与提示合成一个 `message.delta_batch` 帧，ack 驱动合并，`body.subscribe` 只影响该连接的出站过滤。core 侧只保留「快照 + 水位 + 水位后记录」折叠器与待缺缓冲。 | 日志本体 = runtime 进程自有内存对象（工具自有副本，实验命令改写不到——不可改写）；冷启动种子 = pi 会话文件，唯一写方是 pi 子进程（taiji 不写， packages/core/src/domain/chat/apply-entry.ts:765-770 登记的 C-data-12 边界）——不可改写；seq 空间 = bus 计数器（ packages/runtime/src/services/message-bus/message-bus.ts:497-507），实验命令不经 bus 发布——不可改写 | 长期方案：快照与帧构造性同源（都从同一日志切），三处启发式失去存在理由；代价 = runtime 多持一份 session 日志内存（以 anchor 窗口为界，见非功能表）、transport 出站层改动面大、host-internals 新增 `message_end` 替换钩子与 `turn_end` / `agent_end` 钩子（零 custom entry，L41～L46） |
| C 日志放 core（renderer 侧持有） | runtime 只转发帧与文件快照；core 自己把首入的文件快照与在途帧折叠成日志并维护水位。快照通道仍是 `session.history`（文件直读）。批 / 合并落在 core 的 dispatch 入口（` packages/core/src/coordination/route-inbound.ts`）。 | renderer 内存与模块级 Map——实验命令可经 CDP 注入改写（可改写） | 短期看似改动小，但首入仍要把「文件快照」与「在途帧」两个源拼起来（快照不来自日志，「同源」只在首入之后成立，mid-turn reconcile 双计的根因原样保留）；mobile 壳（` packages/mobile-renderer/src/shell/app-runtime.ts`）、btw 线（` packages/renderer/src/stores/btw-replay.ts`）、subagent 虚拟分区多消费方各持一份日志，一致性回到多份。不选 |
| D 独立模块：`packages/session-log/` 纯库 + 独立 journal 落盘，runtime 与 core 都当客户端 | 日志作为独立包写自己的 journal 文件，崩溃后从 journal 恢复。 | journal 文件（工具自有副本）——不可改写 | 与 pi 会话文件形成双持久化（两份真相，迁移 / 损坏 / 重放语义都要新定义），违反「pi 文件是唯一持久化、taiji 不写」的现有边界；多一层 IPC / 文件锁；pi 文件已经是 append-only 日志，第二份 journal 没有消费方。不选 |
| B（已否决候选）双日志补身份：运行时身份注册表 + 幂等 upsert，保留文件基线与 live 分区两套 | `message_start` 注册 `a-uuid`，`message_end` 后绑定 `entryId`，基线复用 live id，core 按 id upsert。 | 文件基线（pi 文件）+ live 分区（renderer 内存，可改写） | 本质仍是两条日志靠身份对齐，窗口结构性存在；用户裁决不做（`sources.md` §2 第 4 行）。不作推荐项，列出仅为说明不选原因 |

A 内部的两个层归属子取舍：

- 快照通道：复用 `session.history` RPC（选）vs 新 RPC。`session.history` 的调用点（切入链步 9′、`refreshHistory`、撤回后刷新、btw 线回放、「加载更早」翻页）语义就是「给我当前视图」，reply 加水位字段即可；`session.subscribe(fromSeq)` 已经承担 seq 回放。新 RPC 只会多一个入口让两个入口的快照再次可能不同步。
- 批 / 合并 / 按需订阅层：runtime transport 出站层（选）vs core dispatch 入口。批必须在 seq 分配之后、WS 分帧之前才做得到「一帧多记录」；core 侧合帧层曾被删（时间窗口型且结构性零命中， packages/core/src/domain/chat/useChat.ts:856 注释；`streaming-perf-design.md` §3.2 引的 `:157` 是行号漂移），拍型批的节拍源（pi stdout pipe 分块）只在 runtime 存在。

推荐方案 A 的契约要点（细节以 `api.md` 为准）：

1. 记录进日志、提示不进日志。事实记录 = `entry`（文件种子与一切 pi 持久化 entry）、`message_start`（在飞占位，key = runtime `a-uuid`）、`block_end`（块闭合全量体）、`message_end`（权威全量体 + usage）、`tool_start` / `tool_end`、`bind`（live key 到 pi entry id 的 1:1 绑定）、`epoch`（翻转）。提示 = `delta{key, contentIndex, from, text}`、`progress`、`ack`。任何记录丢失只影响瞬态显示，不影响收敛。
2. 消费方状态 = `{epoch, W, appliedSeq, anchorEntryId, snapshotMessages, records: Map<seq, record>}`，投影 ≡ `fold(snapshotMessages ⊕ records(seq > W 按 seq 升序) ⊕ inflight ⊕ 已应用 delta)`；`fold` = 现有 `apply-entry` 群 + live 记录 case（唯一派生实现，runtime 折叠快照与 core 折叠记录共用）。
3. 快照应用（锚点拼接，不是合并）：⓪ `snapshot.epoch === 0` = 未激活 session 的文件直读快照 → 整体替换但**不推进 W、不建立水位语义**（无 subscribe 回拉）；激活后首张 epoch ≥ 1 的快照 / 订阅回复按 ① 整体替换；① `snapshot.epoch ≠ local.epoch` → 整体替换；② `snapshot.W < local.W` → 拒绝；③ `anchorEntryId` 在本地分区命中 → 本地锚前缀（文件侧身份严格早于锚的已加载页）保留、锚后整体替换；未命中 → 整体替换；④ 替换后把本地 `seq > W` 的记录按序重放（它们是日志的一部分）。
4. 记录应用：`seq ≤ W` 或 `seq ≤ appliedSeq` → no-op；`seq > appliedSeq + 1` → 进 per-session 待缺缓冲（无定时器：由 seq-gap 回拉补齐或下一张快照替换释放，ADR-0049 Map 分区）；否则 upsert by key 并推进 `appliedSeq`。**顺序门控豁免**：tool 记录（`tool_start` / `tool_end` / `file_changes`）与 `bind` 的 seq 是 runtime 发布序（在 hook / diff 链 await 之后分配，C#10），不参与 `appliedSeq+1` 门控，按 key 幂等 upsert、不进待缺缓冲；`turn_complete` 记录的 seq 恒晚于本回合全部 tool 记录（agent_end 翻译点在 run 末尾），回合在途判定以它为锚。
5. delta 应用：text / thinking 块 `block.len === from` 才追加，否则丢弃、等 `block_end` / `message_end` / 快照（偏移幂等，`ABC→ABCABC` 结构性无效）。块内容存 `chunks: string[]`，渲染拍 `join`。**工具输出尾窗单独门控**（C#9）：`tool_call_update` 提示按 `toolCallId` 锚定到所属工具块，该工具的 `tool_end` 记录（或 `message_end{toolResult}`）已应用即丢弃；`tool_call_start` / `tool_call_update` 不受「块闭合即拒」约束（工具执行发生在 assistant `message_end` 之后）。
6. 身份（D1 修订：U1 / U3 作废后的替代，依据 L41～L46；**现行口径 = C-data-30 与 ADR-0209 ③：本条原述 durable key / `bind` 机制已整体退役**）：消息身份 = 文件行位置（ordinal）+ entry id，双源皆由 pi 分配；不存在 pi `message_end` 替换钩子，extensions/ 内无 `taijiMsgId` / `taijiEntryId` 写入（grep 零命中，存量字段读侧忽略）。user 重载 key 由 host-internals `pi.appendEntry('taiji.client-msg-id', {clientUuid, userEntryId})` 承载（ extensions/taiji/host-internals/src/msg-id-mapper.ts:204，U1 恢复写入，登记号 C-data-30，唯一合法 custom entry 写入）；core 消费侧 `Message.id = 别名 ?? clientUuidMap ?? entryId`（entry-tree-builder `buildClientUuidMap` 只读该 custom entry）。live key 仍由 runtime 分配（assistant `a-<uuid>`、user `u-<clientUuid>`、工具 = pi `toolCallId`）；runtime 侧身份配对 = role + 内容摘要（尾读器单点），`responseId` 与 `timestamp` 不参与任何 join。
7. 删除清单：`mergeBaselineWithLive`（ packages/core/src/domain/chat/store.ts:161-316）、`userMessageText` 多重集判据、尾部保护段、`hydrate` / `reconcileHistory` 的合并分支（ packages/core/src/domain/chat/store.ts:707-790）全部退役，`hydrate` / `reconcileHistory` 退化为 `applySnapshot`；sealed guard（ packages/core/src/domain/chat/effects/registry.ts:217）对 text / thinking 块的六处门控改为「块闭合即拒」，`tool_call_start` / `tool_call_update` 两处改为 toolCallId 锚定 + `tool_end` 闭合门控（C#9）。`Message.textFinalized` 保留为展示派生字段（由 `block_end` / `message_end` 记录应用时置位），不参与任何身份或合并判定。

回合级在途派生点改源（C#6 / L28：以下每个派生点今天都以「∃ assistant.status==='streaming'」为源，message 级 complete 后工具执行窗口内会翻 false；新设计改为记录派生，逐点列出）：

| 派生点 | 现状来源 | 新来源（记录派生） | case |
|---|---|---|---|
| `isGenerating(sid)`（ packages/core/src/domain/chat/store.ts:549-563） | ∃ assistant.status==='streaming' | `turnInFlight` = 本回合 `turn_start` 占位（首个 `message_start` 记录）之后尚无 `turn_complete` 记录；状态主题 `occupancy.turn`（dispatching / generating / settling）为交叉校验源，不是主源 | C6, C8, T1 |
| `isActive(sid)`（ packages/core/src/domain/chat/store.ts:566-568） | isGenerating ∨ pendingSend | `turnInFlight` ∨ pendingSend（pendingSend 语义不变） | C8 |
| `isLruExempt`（ packages/core/src/domain/chat/store.ts:578） | isGenerating ∨ pendingSend ∨ isCompacting ∨ isHandingOff | 同上改源，其余三项不变 | S2 |
| `deriveStatus` 的 streaming 分支（ packages/core/src/domain/chat/derive-status.ts:66-68、:135） | isGenerating ∨ last.status==='streaming' | `turnInFlight` ∨ 末块未闭合（最后 `block_end` 记录未到） | C8, P2 |
| `computeIsStreaming`（ packages/core/src/domain/chat/turn-derived.ts:23-31） | forceWorking ∨ last.status==='streaming' | `turnInFlight`（isLastTurn）∨ 末块未闭合 | T1 |
| `isWorkingTurn`（ packages/ui/src/features/chat/Turn.vue:498-500，经 composer-shell isSessionActive） | sessionActive ∨ isStreaming | 随 `isActive` / `computeIsStreaming` 改源自动跟随，不改组件 | T1, R3 |
| TurnMeta 状态字 worked / working（ packages/ui/src/features/chat/TurnMeta.vue:201-204） | isWorkingTurn | 同上 | T1 |
| sealed guard 六处（ packages/core/src/domain/chat/effects/registry.ts:217） | isLastAssistantStreaming | text / thinking 块门控 = 块闭合；tool_call_start / update 门控 = toolCallId 锚定 + tool_end 闭合 | C2, C8 |
| message 级 `status`（ packages/core/src/domain/chat/effects/finalized-rebuild.ts:135-140 规则 2） | streaming 保持到回合级 | `message_end` 记录 → 该消息 complete；`isInterrupted` 由 `turn_complete{reason:aborted}` 派生 | C1, C6 |

### 开关与状态转移

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
|  切回 session（切入链步 9′ `startEntryHistoryPull`，分区已 hydrate、回合生成中）  |  本地 W 旧、在途 live 记录与 delta 仍在到达  |  `session.history` 返回快照 W_new ≥ W_old  |  自动路径  |  同会话  |  否  |  T1, C1（锚后整体替换 + inflight 在飞体覆盖 + seq 大于 W_new 的本地记录重放；无合并路径）  |
|  切回 session  |  RPC 回复晚到，快照 W_new 小于本地 W  |  `session.history` 返回旧快照  |  自动路径  |  同会话  |  否  |  C4（拒绝：旧快照不覆盖新日志）  |
|  切回 session  |  本地 W 已推进到 W_new 之后  |  新快照 W ≥ W_old 到达  |  自动路径  |  同会话  |  否  |  C4（接受并替换，解除上一行的拒绝态）  |
|  重连（WS 断开期间帧丢失）  |  本地 W 落后于 runtime  |  `useSidebar.onConnected` → `registerAuxiliaryRefresh('focused-history')` → `core.refreshHistory` 快照 + `subscribeSession(sid, W)` 回放记录（ packages/renderer/src/composables/features/sidebar/useSidebar.ts:587-591）  |  自动路径  |  同会话  |  否  |  T2, C4  |
|  重连  |  回放记录乱序（seq 大于 appliedSeq+1）  |  待缺缓冲，不应用  |  自动路径  |  同会话  |  否  |  C2, C4  |
|  撤回后刷新（ packages/core/src/domain/chat/useChat.ts:531-534）  |  活跃分支改变、epoch+1  |  撤回编排成功 → `session.history` 新 epoch 快照  |  命令通道（撤回按钮 → RPC）  |  同会话  |  否  |  S1, S3  |
|  LRU 驱逐后重订阅  |  分区已清、W 与记录缓冲随之销毁  |  驱逐 → `session.unsubscribe`；重进 → `hydrate` ← 快照（ packages/core/src/domain/chat/useChat.ts:1587-1642、 packages/core/src/domain/chat/store.ts:575-580）  |  自动路径  |  同会话（跨驱逐）  |  否  |  S2  |
|  seq-gap 回拉（ packages/core/src/coordination/route-inbound.ts:189-197 → packages/core/src/coordination/subscription-state.ts:233）  |  记录 seq 大于 appliedSeq+1  |  `subscribeSession(sid, appliedSeq)` 返回 runtime 日志中 seq 大于 appliedSeq 的记录；缺段补齐前后续记录只缓冲  |  自动路径  |  同会话  |  否  |  C2, C4  |
|  seq-gap 回拉  |  缺段早于日志锚（W_old 小于锚）  |  subscribe 返回 `gap:true` + 整张快照  |  自动路径  |  同会话  |  否  |  C7（整体替换）  |
|  runtime 重启  |  新 bus、seq 从 1 重新分配、epoch 翻转  |  `resubscribeAll` 重置基线（ packages/core/src/coordination/subscription-state.ts:470）+ `refreshHistory` 新 epoch 快照  |  自动路径  |  跨会话（重启后）  |  否  |  T2, S3  |
|  分支操作（revoke 树导航、fork）  |  活跃路径改变  |  runtime 追加 `epoch` 记录 + 快照（fork = 新 session 新日志）  |  命令通道  |  同会话  |  否  |  S3, S1  |
|  mobile 壳重连对账  |  WS 断开期间帧丢失  |  packages/mobile-renderer/src/App.vue:217-224 connected watch 直调 `refreshHistory(activeSessionId)`（经 packages/mobile-renderer/src/shell/app-runtime.ts:545-547 转发 core），不经 `registerAuxiliaryRefresh`  |  自动路径  |  同会话  |  否  |  S4（核对直调入口走同一快照路径；resync-entries 枝覆盖 mobile 直调）  |
|  btw 线回放  |  线 session 独立日志；runtime 侧对 btw 线是注册表取线文件 → 文件直读（ packages/runtime/src/services/session/history-reader.ts:304-305，与主会话同一转换链，不经 `ensureProcess`）  |  `btw-replay.ts` 的 `hydrate` ← 线 sessionId 的 `session.history` 快照（未激活线 = epoch 0 文件直读快照）  |  自动路径  |  同会话（线）  |  否  |  S4（含 packages/renderer/src/stores/btw-replay.ts:5-6 头注漂移顺手修复）  |
|  首次 hydrate（分区为空或只有乐观气泡）  |  `send` 乐观气泡（key `u-<clientUuid>`）先于快照到达  |  `hydrate` ← 快照；随后 `message_end(user)` 记录按 key upsert 乐观气泡，`bind` 回填 `piEntryId`  |  自动路径  |  同会话  |  否  |  C4, I3  |
|  首次 hydrate  |  `message_end(user)` 记录无 clientUuid 标记（agent 工具直发：session-manager `send_to_session`、画布回推）  |  现行（C-data-30）：不存在替换钩子写 `taijiMsgId`（原设计已随 ADR-0209 ③ 退役）；带标记 user 消息的重载 key 由 `taiji.client-msg-id` custom entry 承载（ msg-id-mapper.ts:204 `pi.appendEntry`，U1 恢复写入），无标记的工具直发消息重载 key 退回 entry id  |  工具通道  |  同会话  |  否  |  I3  |
|  加载更早（`useChat.loadMoreHistory`）  |  本地锚前缀已加载若干页  |  `session.history{cursor}` 返回前缀段一页（不进 seq 空间），按文件侧身份头部去重后前插  |  命令通道（「加载更早」按钮 → RPC）  |  同会话  |  否  |  C7  |
|  快照锚点拼接  |  `anchorEntryId` 在本地分区命中  |  本地锚前缀保留、锚后整体替换  |  自动路径  |  同会话  |  否  |  C7  |
|  快照锚点拼接  |  锚未命中（锚前未加载、epoch 翻转）  |  整体替换  |  自动路径、命令通道  |  同会话  |  否  |  C7, S3  |
| 分区投影（无条件保护：永不合并） | 状态可能被改写者：在途帧（并发进程 pi）、RPC 回复晚到、被委托执行的命令经 CDP 改写 renderer 内存、并发 runtime 实例 | 快照到达 | 自动路径 | 同会话 | 是 | C1, C3, C4（断言替换后 `投影 ≡ fold`，无第二条拼接路径） |
|  durable key `taijiMsgId`（无条件保护：分区内至多一次）  |  已存在 durableKey=X 的消息  |  另一 `bind` 记录把不同 `piEntryId` 绑到 X  |  自动路径  |  同会话  |  是  |  I2（拒绝后者并 warn）  |
|  durable key `taijiMsgId`  |  同 durableKey 重复 `bind` 且 piEntryId 同值  |  记录到达  |  自动路径  |  同会话  |  否  |  I2（幂等 no-op，解除上一行拒绝态不影响已绑定消息）  |
|  durable key `taijiMsgId`  |  `message_end` 帧无 `taijiMsgId`（host-internals 未装 / 旧版）  |  记录到达  |  自动路径  |  同会话  |  否  |  I2（durableKey 缺省 + warn 一次，不按 timestamp / responseId / 正文猜）  |
|  durable key `taijiMsgId`  |  `bind` 先于其 `message_end` 记录到达  |  记录到达  |  自动路径  |  同会话  |  否  |  I2（进待缺缓冲，新快照释放；无定时器）  |
|  tool 记录（`tool_start` / `tool_end` / `file_changes` / `bind`）  |  seq = runtime 发布序，可晚于其后 pi 事件（hook / diff 链 await 之后）  |  记录到达  |  自动路径  |  同会话  |  否  |  C8（顺序门控豁免：按 key 幂等 upsert，不进待缺缓冲；`turn_complete` 恒在其后作回合锚）  |
|  运行中工具块（`tool_start` 已应用、`tool_end` 未到）  |  `tool_call_update` 提示到达；assistant `message_end` 已先到  |  到达  |  自动路径  |  同会话  |  否  |  C8（toolCallId 锚定仍应用；`tool_end` 后到达的 update 丢弃）  |
|  查看离线会话（未激活、无日志）  |  切入链步 9′ 历史拉取先于 switch 返回  |  `session.history` 返回 epoch 0 文件直读快照（无水位语义）  |  自动路径  |  同会话  |  否  |  C9（消费方普通 hydrate、不推进 W；激活后首张 epoch ≥ 1 快照整体替换）  |
|  system 消息（B2 工具集变更，`message_end{system}`）  |  现被 adapter 跳过（ packages/runtime/src/infra/pi/event-adapter.ts:1237-1241），文件侧有 entry  |  新设计不跳过：入日志为 `entry` 记录（reducer no-op，不显示）  |  自动路径  |  同会话  |  否  |  R1（export(log) ≡ 文件重放含 system）、R2（登记表按不跳过对账）  |
|  `_recordSelection` 静默追加的 model_change（virtual model 会话每次提示， node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:284-295）  |  无 RPC 事件；`taiji:model-select` 实时分诊通道已随 ADR-0209 退役，model_change 无扩展转发（api.md 登记表 model_change 行为现行口径）  |  切换行由尾读确认（`buildSnapshotMessages`）与历史窗口（`liftHistoryToEntries`）两路喂 core `dispatchModelChangeEntry`，不再依赖 reload  |  自动路径  |  同会话  |  否  |  登记取舍：不新增观察钩子（重审触发见显式不做表）  |
|  已闭合块（`block_end` / `message_end` 已应用，len 固定）  |  旧 delta（from 小于 len）到达，含 seq-gap 回放场景  |  到达  |  自动路径  |  同会话  |  否  |  C2（丢弃，`ABC` 保持 `ABC`）  |
|  本地记录缓冲中 seq 大于 W 的记录  |  新快照 W 小于本地 W  |  到达  |  自动路径  |  同会话  |  否  |  C4（拒绝快照，记录不丢）  |
| pi 会话文件（无条件保护：runtime 不写） | 改写者枚举：runtime 进程（本任务新增代码）、被委托执行的命令、子代理、并发进程 pi（合法唯一写方） | 任何路径写入 `agent/sessions/**` | 自动路径、命令通道、工具通道 | 跨会话 | 是 | C5（静态扫描：runtime 对会话文件零写点，沿用 C-data-12 既有检查） |
| 节拍（无条件保护：零定时器） | 改写者枚举：本任务新增代码、后续 PR | 新增 `setTimeout` / `setInterval` / 判死等待 | 自动路径、命令通道、工具通道 | 跨会话 | 是 | C5（静态扫描零命中） |
|  实例与数据目录（验收独占资源）  |  改写者枚举：并发 case、被委托执行的命令（误杀实例）、子代理  |  真机 case 启动 / 清理 dev 实例  |  自动路径  |  跨会话  |  否  |  T1, T2, R1, I1, P1, P4, S1, G1, G3（资源列 `app-instance` 串行 + 按 PID 清理，verify-taiji §5）  |
|  taiji 自产提示行（`notice` 记录）  |  同 runtime 生命周期内已发出；runtime 重启后日志从文件重种子（pi 无对应 entry）  |  切回 / 重连 / seq 回拉 → 快照与 `records` 带回  |  自动路径、命令通道（停止按钮 / fork / 撤回触发的提示）、工具通道  |  同会话（重启后不保留，一次性语义）  |  否  |  R3, T2（重启形态：横幅随新 epoch 快照不复活 = 现状）  |
| 对话流可显示内容（无条件保护：全部纳入） | 改写者枚举：新增组件 / 新帧类型 / 新 customType 未登记、被委托执行的命令与子代理新增显示面、后续 PR | 新增或改动对话流显示内容 | 自动路径、命令通道、工具通道 | 跨会话 | 是 | R2（对账表机检：ui 组件数据来源 → 记录种类 / 状态主题映射缺失即红） |

## 验收是什么

本次验收重点：任意「帧 × 快照 × 回放 × epoch」交错下投影 ≡ fold(log)（三个脱敏 fixture 复现 + 性质测试），真机切回 / 重连无重复，快照来源可证（切回不读文件不调 `get_entries`），export(log) ≡ 文件重放，对话流可显示内容逐类登记且重同步后可得（对账表机检 + 真机 R3），以及改造前后 `scripts/render-sampling/` 采样对照。
验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

任务根：
- packages/shared/src/
- packages/core/src/domain/chat/
- packages/core/src/domain/session/
- packages/core/src/coordination/
- packages/core/src/transport/
- packages/core/probes/chat-log/
- packages/runtime/probes/chat-log/
- packages/runtime/src/services/session-log/
- packages/runtime/src/services/session/
- packages/runtime/src/services/message-bus/
- packages/runtime/src/services/ports/
- packages/runtime/src/transport/
- packages/runtime/src/infra/pi/
- packages/runtime/src/infra/logger.ts
- packages/runtime/src/__tests__/
- packages/ui/src/features/chat/
- packages/ui/src/locale/
- packages/renderer/src/composables/features/sidebar/
- packages/renderer/src/composables/features/chat/
- packages/renderer/src/composables/panel/
- packages/renderer/src/components/panel/
- packages/renderer/src/stores/btw-replay.ts
- packages/renderer/src/__tests__/
- packages/mobile-renderer/src/shell/
- packages/mobile-renderer/src/__tests__/
- packages/mobile-renderer/src/features/__tests__/
- packages/mobile-renderer/src/locales/
- extensions/taiji/host-internals/src/
- extensions/taiji/host-internals/probes/chat-log/
- e2e/chat-log/
- e2e/fixtures/chat-log/
- scripts/check-chat-log-completeness.mjs
- scripts/check-chat-log-completeness.d.mts
- scripts/lib/chat-log-ast.mjs
- scripts/lib/chat-log-ast.d.mts
- packages/runtime/src/index.ts
- .changeset/fix-chat-prune-sev1.md
- scripts/render-sampling/
- docs/chat-log/baseline/
- docs/chat-log/t1-rootcause.md
- scripts/check-session-hidden-surface.mjs
- taste-lint/rules/no-chat-ops-in-components.mjs
- docs/adr/decisions.md
- docs/architecture/data-source-registry.md
- docs/constraints.json
- docs/testing/e2e-map.json
- docs/testing/domain-slices/
- scripts/check-cross-process-literals.mjs

任务根扩注（perf-batch 枝，2026-11-30）：上表在原声明基础上补七项——`packages/ui/src/locale/`
（思考行进度 chip 的 i18n 双侧 key）、`packages/renderer/src/composables/features/chat/` +
`composables/panel/`（`body.subscribe` 经 useChat 端口与 ChatViewDeps 装配到 UI）、
`packages/runtime/src/services/ports/`（chat-log 端口面 `SessionChatLogPort` 加 `blockText`）、
`docs/chat-log/baseline/`（G5 的改造前采样基线文件，design.md 自身在 G5 行引用它）、
`docs/chat-log/t1-rootcause.md`（新增发现 / 缺陷登记的既有落点，T-e / T-e2 / T-f / T-j 各轮都往
它追加「新增发现」段；本枝登记 F-2026-11-30-1/-2/-4 的修复落点与新发现的 F-2026-11-30-15）、
`scripts/check-session-hidden-surface.mjs` 与 `taste-lint/rules/no-chat-ops-in-components.mjs`
（两者是 pre-commit 强制的「载体 ↔ 清单」同步闸：前者登记 protocol.ts 的 hidden 字段行号、
后者登记 ChatStoreOps 字段集，本枝改动这两处载体时不同步即红，属机械连带而非范围外扩）。
- docs/testing/render-sampling.md

禁改路径：
- node_modules/@earendil-works/（pi 实装：不修改、不 fork，AGENTS.md MANDATORY）
- apps/electron/main/
- packages/session-delivery/
- packages/subagent-core/
- packages/zcode-subagent-cli/
- extensions/universal/
- extensions/taiji/canvas/
- extensions/taiji/system-prompt/
- extensions/taiji/system-prompt-trace/
- packages/shared/src/constants.ts（ENV_WHITELIST_PREFIXES SSOT）
- scripts/merge/
- .githooks/

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| log-core（契约新面，高风险） | shared 协议新增记录 / 提示帧与 `session.history` / `session.subscribe` reply 字段；core 投影折叠器（快照 + 水位 + 记录待缺缓冲 + 偏移幂等 + 分块链表 + tool 记录顺序豁免与工具尾窗门控）；回合级在途派生点改源（`isGenerating` 族）；删除 `mergeBaselineWithLive` / user 文本多重集 / status 保护段，`hydrate` / `reconcileHistory` 退化为 `applySnapshot`；三个脱敏 fixture 复现 + 性质测试 + 静态扫描；顺手修复项： docs/constraints.json `_meta.fields.dimensions` 补齐实装 14 值（B#3） | trunk | C1, C2, C3, C4, C5, C6, C7, C8, C9 |
| log-runtime（高风险） | runtime `SessionLog`（种子时点 = session 激活 / reattach 路径；追加 / 快照切 W + inflight / epoch；`session.history` 只从日志切，未激活 session 走 epoch 0 文件直读）；event-adapter 与 event-interpreter 产记录（`message_end{system}` 不再跳过；`entry_appended` 覆盖 custom / custom_message / context_edit / compaction 全部 entry 类型）；taiji 自产提示行 `notice` 记录化（含 mobile 动作通知 `notice.append` RPC）与 `turn_complete` / `file_changes` / `bash_start` 记录；bus 记录类 topic（入日志不入 ring，`session.restored` 等生命周期帧留 ring）；记录种类登记表（映射 / 显式排除 / 不消费 三类）+ 对账表 + 机检脚本；`session.logDump` 验收 RPC | log-core | R1, R2, T2 |
| identity-bind（契约新面） | 已随 ADR-0209 ③ 退役（`identity-bind.ts` 删除、`message.bind` 帧与 `taijiMsgId` / `taijiEntryId` 协议面移除）：不存在 `message_end` 替换钩子与 `turn_end` / `agent_end` 钩子写消息体字段；现行 = 消息身份取文件行位置（ordinal）+ entry id（C-data-30），user 重载 key 由 `taiji.client-msg-id` custom entry 承载（ msg-id-mapper.ts:204 `pi.appendEntry`，U1 恢复写入） | log-runtime | I1, I2, I3 |
| perf-batch | transport 出站层每 event-loop 拍批（`message.delta_batch`）；delta 偏移幂等 + `chunks` 链表 + 每批一次响应式触发；思考链 `progress`（块内累计口径；progress-only 批按字数阈值延迟 flush，thinking-liveness）/ `body.subscribe` / `block_end` 权威推送；`message.text_delta` 仅为 subagent-tee 路径保留；出站守卫扩展到 reply 路径（P10）；`client.ack` | log-runtime | P1, P2, P4 |
| resync-entries | 切回 / 重连（桌面 `registerAuxiliaryRefresh` 与 mobile `App.vue` connected watch 直调两条路径）/ 撤回（revoke 编排内主动广播新 epoch 快照）/ LRU 重订阅 / 重启 / 分支 epoch / btw / 加载更早 全部退化为「按水位替换」；重同步入口诊断记录；可显示内容重同步可得性真机覆盖；顺手修复项：packages/renderer/src/stores/btw-replay.ts:5-6 头注漂移（B#1） | log-core, log-runtime | S1, S2, S3, S4, S5, R3 |
| gpu-compositor（长叶） | ` scripts/render-sampling/lib.mjs` 扩展（CDP `Performance` 长任务 / `LayerTree` 合成层数采集 + 可配置样式属性，L21）；`AggregateTape.vue` 的 `mask-image` 改绝对定位渐变覆盖层；连续动画只允许 transform / opacity 且离开视口暂停；屏外 turn `content-visibility: auto` + `contain-intrinsic-size`；流式区附近禁 `backdrop-filter` | perf-batch | G1, G2, G3 |
| conflation-ack（长叶） | 出站队列按 `ack` 滞后合并同块 delta（≥2 条未发即 concat 为一条） | perf-batch | K1 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 日志驻留以锚窗口为界：anchor 之前的历史只经「加载更早」翻页回复送达，不常驻日志 | 容量 | 10k 消息会话的日志常驻 ≈ 文件大小（10～30MB）× 活跃 session 数，runtime 内存成倍增长 | 立即（首个长会话切入） |
| 畸形记录单一降级出口：记录构造点统一走 event-adapter 既有「warn + 丢弃该条、不中断流」形态（ packages/runtime/src/infra/pi/event-adapter.ts:1229-1245 先例），不各自 try/catch | 可靠性 | 多入口各自降级，降级方向与日志形态漂移；pi 行为漂移时静默丢帧且无信号 | 下一次 pi 升级（≤3 个月） |
| 日志完备性机检：记录种类登记表 ↔ event-adapter 消费的 pi 事件集合按三类对账（映射到记录 / 显式排除 / 不消费），新增被消费事件未登记即红；对话流可显示内容对账表逐行映射 | 业务安全 | pi 新增或漂移的事件不入日志，live ≠ reload 回潮且无信号 | 下一次 pi 升级（≤3 个月） |
| reply 路径出站守卫：`session.history` / `session.subscribe.records` 现无出站守卫（守卫只挂 publish， packages/runtime/src/transport/session-message-handler.ts:770），U9 未采纳时含图快照重复出站 | 容量 | 含图会话每次切回 / 重连都重发 MB 级 base64，WS 与 renderer 内存抖动 | 立即（首个含图会话） |
| 重同步诊断记录：每个重同步入口写一条 runtime 日志（callsite、sessionId、快照 W / epoch、替换前后消息数与身份计数；不记正文与图片） | 可靠性 | 下一次重复事故仍无法归因触发器（`rootcause-review.md` §6 未闭环项 1） | 下一次事故 |
| pi 消息体身份字段（原设计 `taijiMsgId` / `taijiEntryId`，拟由 host-internals `message_end` 替换钩子写入）：**未落地且已随 ADR-0209 ③ 退役**——不存在替换钩子，extensions/ 内零写入，pi 文件零新增字段（存量字段读侧忽略）；现行 = 消息身份取文件行位置（ordinal）+ entry id，user 重载 key 由 `taiji.client-msg-id` custom entry 承载（ msg-id-mapper.ts:204 `pi.appendEntry`，U1 恢复写入，C-data-30） | 可靠性（持久化格式） | 该 custom entry 由 host-internals 写入 pi 文件，改 customType 或载荷字段名会让旧文件与新 runtime 对不上；不声明则无人知道只能加字段 | `taiji.client-msg-id` custom entry 形态变更时 |
| 记录载荷中的图像 base64（toolResult ImageContent / user 附件）：日志内存与快照体积随图片线性增长 | 容量 | 含图工具结果的长会话，日志与每张快照都携带 base64（单张截图 1～4MB），切回首屏与 WS 帧体积成倍 | 立即（首个含图会话） |

### 显式不做

| 项 | 理由 | 题目提及 | 重审触发 |
|---|---|---|---|
| `textFinalized` 作 live-only 判据的短期方案 | 对抗审查三个反证（磁盘领先 live 帧仍双计 / 丢 A204 / `message_end` 到 `tool_execution_end` 之间运行态失真），用户否决不得再提 | 是（题目否决） | 不重审（`sources.md` §2 第 3 行） |
| B 族双日志补身份路线 | 仍维护文件基线与 live 分区两条日志的一致性，窗口结构性存在 | 是（题目否决） | 不重审（`sources.md` §2 第 4 行） |
| 任何定时器 / 判死等待（setTimeout 类、静默判死、墙钟超时） | ADR-0190 禁令；批节拍由 pipe 分块驱动，rAF 是渲染帧时钟 | 是（题目禁令） | 不重审 |
| 日志独立落盘 journal | pi 文件已是 append-only 持久化且唯一写方是 pi；第二份真相需要迁移与损坏语义 | 否 | pi 文件不再是 append-only，或需要在 runtime 重启后不重读文件即恢复 live key |
| 跨 runtime 重启的 live key 稳定（简化实现 + 代价：epoch 翻转后 key 切换为 entry id，消费方展开态 / 滚动锚按新 key 重置，与现状一致） | 重启是低频事件；bind 记录已让重启前的 `piEntryId` 可用 | 否 | 用户报告重启后展开态丢失成为问题 |
| `responseId` 作身份契约 | 上游 optional 且无全局唯一契约（ node_modules/@earendil-works/pi-ai/dist/types.d.ts:379） | 否 | pi 上游给出唯一性契约 |
| 每次 `message_end` 调全量 `get_entries` 取 entry id | node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-513 先复制完整 entries 再切 since，大会话不可每条消息调用 | 否 | pi 提供 O(1) 增量 entry 查询 |
| 思考链流式期逐 token 渲染 markdown / 逐 token 高亮 | 流式期思考链零可见输出（`streaming-perf-design.md` §1），点开才渲染 | 否 | 用户要求流式可见思考正文逐字渲染 |
| 日志独立容量阈值 / 淘汰策略 | 锚窗口 + 既有 LRU 已界定驻留，再加阈值是重复保险 | 否 | 单 session 锚窗口内记录数超过 5 万 |
| 日志轮转 / 过期通道 | 日志不落盘；pi 文件与 tee 日志的轮转不属本任务 | 否 | 日志改为落盘时 |
| GPU 条目之外的视觉改动 | 题目只要求减负，不改视觉 | 否 | 用户提出视觉变更 |
| tee 采样（`TAIJI_CHAT_LOG_TEE_SAMPLE_N`、按级别采样 delta 行） | 与 packages/runtime/src/infra/logger.ts:910-911「逐行原样写 JSONL——不合并 delta、不采样、不丢弃行」铁律冲突；pi 卡死时 tee 是唯一证据，保真优先于体积（托管定稿 A#3） | 是（题目提及的性能减负项，裁决不做） | tee 体积成为磁盘 / IO 问题且有「采样不丢记录」证据的方案时 |
| `_recordSelection` 静默 model_change 的 live 观察钩子（virtual model 会话每次提示追加、无 RPC 事件， node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:284-295） | 只影响 pi-virtual 会话的切换行在 reload 才出现；补观察钩子（agent_start 钩子读 branch 尾 diff → custom_message 通知）需新增写文件路径 | 否 | pi-virtual 会话的切换行 live 缺失被报告 |
| `message.text_delta` 在 subagent-tee 路径的退役 | tee 依赖逐条 `message.text_delta` 产 `subagent.stream_chunk`（ packages/runtime/src/infra/subagent-control/subagent-tee.ts:274-277，B2 chunk 契约） | 否 | subagent-tee 改造为消费记录流时 |
| fork 分支状态翻转反馈行进日志 | 无 session 归属（源 = 全局 `config.sessions` groups diff），进 session 日志需伪造归属 | 否 | 分支状态行被报告在切回后丢失成为问题 |
| 冷启动种子的变更集静态解析改为 `file_changes` 记录 | 种子路径无 runtime 记录可读，静态解析是唯一来源；live 侧以记录为唯一来源已消除双管线的 live 半边 | 否 | `fileChanges` live ≠ reload 被报告 |

### 编号对照

| 编号 | 含义 |
|---|---|
| card-01 | 修剪阶段「开关在途」缺陷清单：开关切换在途窗口内的竞态与半生效态 |
| card-03 | 修剪阶段「竞态」缺陷清单：并发与共享状态下的交错缺陷 |
| card-04 | 修剪阶段「注入与伪造」缺陷清单：不可信输入与外部进程输出的注入、伪造、越权写入 |
| U1～U12 | 本文「未决点」节编号（需用户裁决的读法，每条附建议） |
| A#1～A#6 / B#1～B#4 / C#1～C#11 | D2 设计缺陷提示编号（fact-check.md「设计缺陷提示」节顺序：A 外部接口簇 / B 环境簇 / C 方案前提簇），处置见「D2 处置表」 |
| N1～N10 | 「未核实风险处置」表行号（对应 fact-check.md「未核实风险」节顺序） |
| L01～L51 | 「方案依赖的论据清单」编号；L41～L51 为本轮新增交 D5 补核 |

## 未决点

裁决（2026-11-29）：U-bind 由用户裁决「做，纳入本树」；其余由宿主按 D1 建议读法定稿。核实义务转 D2（fact-check.md）。

| 编号 | 未决点 | 建议读法 | 裁决 |
|---|---|---|---|
| U0 | identity-bind 枝是否纳入本树 | 纳入 | **用户裁决：做，纳入本树**（枝与 I1～I3 保留） |
| U1 | `bind` 记录的 join 键（原读法：`message.timestamp` 相等） | 原读法作废 | **作废（托管定稿 C#3）**：D2 P3a / L09a / L09b 证实 faux（验收环境）abort 回合 start≠end、多轮共享 timestamp，timestamp join 零命中或多命中；C#3 的替代（L41～L44 `message_end` 替换钩子写 `taijiMsgId`，见契约要点 6）亦未落地并随 ADR-0209 ③ 退役——现行 = `bind` 机制不存在，user 重载 key 由 `taiji.client-msg-id` custom entry 承载（ msg-id-mapper.ts:204 `pi.appendEntry`，U1 恢复写入，C-data-30） |
| U2 | 日志驻留窗口（锚）缺省大小 | 缺省锚 = 冷启动种子读入的最后 N 个 turn（沿用 `session.history` 现有 `limitTurns` / `maxBytes` 窗口参数），更早走翻页；N 的取值实施期按 10k 消息会话内存采样定 | **采纳**（实施参数，不进本表裁决） |
| U3 | agent 工具直发的 user 消息（无 clientUuid）是否也绑定（原读法：`turn_start` 钩子读 `getLeafId()`） | 原读法作废 | **作废（托管定稿 C#2）**：D2 P12 证实 `turn_start` 时 `getLeafId()` 指向上一条 entry、msg-id-mapper 无零命中检查；C#2 的替代（`message_end{user}` 替换钩子写 `taijiMsgId`）亦未落地并随 ADR-0209 ③ 退役，不存在替换钩子——现行 = `taiji.client-msg-id` custom entry（ msg-id-mapper.ts:204 `pi.appendEntry`，U1 恢复写入，C-data-30）只承载带标记 user 消息，无标记的工具直发消息重载 key 退回 entry id |
| U4 | `message.delta_batch` 是否同时承载非 chat 的 stream 帧（`session.exited` / `session.restored` 等） | 否：ring 保留给 session 生命周期帧，批只装记录与提示 | **采纳** |
| U5 | tee 采样比（每 N 条 delta 一行） | 不做 | **不做（托管定稿 A#3）**：与 logger 逐行原样写铁律冲突，P3 case 撤销；登记进显式不做表（重审触发：tee 体积成为磁盘 / IO 问题且有采样不丢记录证据的方案时） |
| U6 | 性能对照判读阈值（P1） | 三项指标：renderer 每秒长任务数 后 ≤ 前的 50%；每百条 delta 的分区 ref 赋值次数 后 ≤ 前的 10%；GPU 合成层数 后 ≤ 前（原指标 ③「runtime JSON 解析行数」随 L13a 虚构处置删除，C#1）。longtask / LayerTree 采集函数随 GPU 枝扩展进 render-sampling lib（L47），基线与改造后用同一扩展版 lib | **采纳**：阈值由 D5 核实可测性（L47）后定稿；基线在 perf / gpu 枝开工前采集入库 |
| U7 | 思考链 delta 的其他消费方（cache-probe 指纹采集、smart-context、`subagents:log`）是否依赖逐条 delta | 结论回写 | **采纳并回写（D2 P6）**：extensions 零消费（cache-probe / smart-context 无 delta 钩子，`subagents:log` 是日志通道名）；真正依赖逐条 delta 的只有 subagent-tee（`message.text_delta` → `subagent.stream_chunk`）与 core registry → `message.text_delta` 为 tee 路径保留（托管定稿 C#8），U4 同步修订：`session.restored` 等生命周期帧留 ring（C#7） |
| U8 | `bind` 是否也覆盖 toolResult entry（边界事件带 `toolResultEntryIds`） | 本期只绑 assistant；toolResult 以 `toolCallId` 幂等（现状 `deliveredToolResultIds`， packages/core/src/domain/chat/apply-entry.ts:136-155） | **采纳**（本期只绑 assistant） |
| U9 | 记录载荷中的图像 base64 是否改为「runtime 落 image-cache 后记录只存路径引用」 | 建议改：runtime 构造 `message_end{toolResult}` / `message_end{user}` 记录时先经 attachment-store 既有写点落盘，记录只带路径与内容 hash；代价 = 记录构造多一次 IO（落盘失败 → 记录降级携带 base64 并 warn）；不改则日志内存与快照体积随图片线性增长 | **采纳**（宿主，托管授权）：runtime 构造记录时先经 attachment-store 既有写点落 image-cache，记录只带路径 + 内容 hash；落盘失败 → 记录降级携带 base64 并 warn。冷种子扫描文件时走同一落盘函数，保证 live ≡ reload。D2 核实体积事实（P10） |
| U10 | taiji 自产 `notice` 记录跨 runtime 重启的语义：重启后日志从 pi 文件重种子，提示行消失（= 现状「重开即消失」）；是否需要落盘保留 | 建议不落盘：一次性通知语义保持，重启后横幅 / 提示行不再出现与现状一致；需要跨重启保留时改为写 pi custom entry（进文件）再裁决 | **采纳**（宿主，托管授权）：不落盘，一次性语义保持；重审触发 = 用户要求跨重启保留提示行时改为 pi custom entry 再裁决 |
| U11 | skill 注入提示行与 fork 成功反馈行是否升级为 `notice` 记录（现为 renderer 会话内存态 / transient feed） | 建议升级：原话要求「所有对话流会显示的内容都要纳入」，两者都在对话流区域显示；升级后切回 / 重连可得且幂等（现状靠 ring 回放碰运气） | **采纳**（宿主，托管授权）：两者升级为 `notice` 记录（原话「理论上所有对话流会显示的内容，都要纳入」） |
| U12 | 自动重试指示（RetryIndicator，Panel / Composer 区）是否纳入状态主题 `retry` | 不在对话流内，本期不纳入（对账表登记为 UI 本地态）；用户要求重连后重试横幅恢复时升级为 last-value 状态主题 | **采纳**（宿主，托管授权）：本期不纳入，对账表登记 UI 本地态；重审触发 = 用户要求重连后重试横幅恢复 |

## 方案依赖的论据清单

D1 只登记不核实；D2 按「编号 / 论据 / 分类 / 证据 + 原文粘贴」核实。标「已核实」的条目来自 `upstream-facts.md`，D2 复核行号即可。

| 编号 | 论据 | 拟核实手段 |
|---|---|---|
| L01 | message-bus 对 stream / state 类 publish 分配 `seqCounter` 并写入 `message.seq`；transient 类（`message.text_delta` / `message.thinking_delta` / `thinking_start` / `thinking_end`）不分配 seq、不入 ring（ packages/runtime/src/services/message-bus/message-bus.ts:497-507、`:214-230`） | 读源码并粘贴行原文 |
| L02 | `session.subscribe` 回复 = ring snapshot（按 fromSeq 过滤）+ stateSnapshot + lastSeq + gap；gap 判定 = fromSeq 小于 ring 最旧 seq（ packages/runtime/src/transport/session-message-handler.ts:970-1012） | 读源码 |
| L03 | `message_end` 帧的 entry 由 runtime 合成（无 pi entry id；timestamp = 到达时刻），assistant 帧由 interpreter 附加 `messageId`（ packages/runtime/src/infra/pi/event-adapter.ts:1229-1260、 packages/runtime/src/services/session/event-interpreter.ts:807-817） | 读源码（已核实，upstream-facts §1） |
| L04 | pi `_emit` 先于 `appendMessage` 分配 entry id（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:734-752） | 读 dist（已核实，upstream-facts §2） |
| L05 | `turn_end` 扩展边界事件携带 `turnIndex` / `message` / `toolResults` / `messageEntryId` / `toolResultEntryIds` / `outcome`（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:476-500）；RPC 级 `turn_end` 只有 `{message, toolResults, type}`（tee 实测） | 读 dist + 粘贴行；RPC 形态以 `adversarial-review-k3.md` §3 与 tee 为准 |
| L06 | extension `pi.appendEntry(customType, data)` → `appendCustomEntry` → `_emit({type:'entry_appended', entry})`，事件携带完整 entry（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:2685-2691；D2 订正原引 :2680-2690） | 读 dist（本会话已读，D2 粘贴复核） |
| L07 | host-internals 已有 `pi.on('turn_end', ...)` 钩子与 `pi.appendEntry('taiji.client-msg-id', {clientUuid, userEntryId})` 先例（ extensions/taiji/host-internals/src/msg-id-mapper.ts:13-15、`:102-128`） | 读源码 |
| L08 | `taiji.client-msg-id` 在 core reducer 为显式 no-op（ packages/core/src/domain/chat/apply-entry.ts:765-770），新增 `taiji:assistant-entry-id` 走同一 case | 读源码 |
| L09 | assistant `message_start` 发的是 `{...partialMessage}` 拷贝，含 `timestamp`；`message_end` 发 `finalMessage`（ node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:286、`:317`、`:330`）；真实 provider 两者 timestamp 同值，faux abort 路径不同值、多轮可共享（D2 L09a / L09b）——bind 已不使用 timestamp join（L41～L46），本条只作事实保留 | 读 dist（D2 已核实） |
| L10 | runtime 已 import core `apply-entry` 群（ packages/runtime/src/infra/pi/message-converter.ts:33），日志折叠器可在 runtime 复用同一派生实现 | 读源码 |
| L11 | core reducer 的 entry 类型 case 集合：role 级 8 个（toolResult / bashExecution / compactionSummary / custom / branchSummary / user / assistant / system， packages/core/src/domain/chat/apply-entry.ts:684-709）+ entry 类型级（message / compaction / model_change / branch_summary / custom_message / custom / label / usage / context_edit / default， packages/core/src/domain/chat/apply-entry.ts:749-785）；custom / label / usage / context_edit / 未建模类型 no-op | 读源码（D2 已订正措辞：`custom_message` 是 entry 类型而非 role） |
| L12 | pi 持久化路径的 RPC 可观测事件：`thinking_level_changed{level}`（仅变化时， node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:2026-2028）、`compaction_end`（四处）、`session_info_changed`；`appendModelChange` 四处均无 RPC 事件、model_change 无扩展转发——`taiji:model-select` 实时分诊通道已随 ADR-0209 退役（`event-interpreter-model-change-record.ts` 一并删除，event-interpreter 现无 model_select 消费点）：pi appendModelChange 落盘 `model_change` entry 后，经尾读确认（ packages/runtime/src/services/session/tail-reader-snapshot.ts 的 `buildSnapshotMessages`）与历史窗口（ packages/runtime/src/infra/pi/message-converter.ts 的 `liftHistoryToEntries`）两路喂 core 的 `dispatchModelChangeEntry`（ packages/core/src/domain/chat/apply-entry.ts:729）；`appendLabelChange` :2699 是 extension API `setLabel`（任意扩展可写）、:3288 / :3301 在 `navigateTree` 内（revoke 由 runtime 发起） | 读 dist + grep `_emit({ type:`（D2 已核实 L12 / L12a / L12b） |
| L13 | wire 上每个流式事件只有一行 `message_update`（内嵌 text_delta / thinking_delta / toolcall_delta 子类型， node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:15-26 原样改写； node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:300-304 从不 emit 独立 `text_delta`）；event-adapter 只消费 `message_update`（ packages/runtime/src/infra/pi/event-adapter.ts:181-204）；**不存在「每事件双发」**，perf §4 第 1 条「解析减半」前提不成立（D2 L13a / P7 虚构处置） | 读 dist + tee 计数（D2 探针 out-tee-count.json） |
| L14 | `seqHighWater` 让 seq 在 `clearSession` 后继承高水位，但 runtime 重启后归零（ packages/runtime/src/services/message-bus/message-bus.ts:426-433、`:703`、`:747`、`:915-925`）；消费方 `resubscribeAll` 对新 bus 重置基线（ packages/core/src/coordination/subscription-state.ts:470） | 读源码并粘贴行 |
| L15 | LRU 驱逐 → `session.unsubscribe` RPC（ packages/core/src/domain/chat/useChat.ts:1628-1645）；重进 → `reconcileHistory` 未 hydrate 分支 → `hydrate`（ packages/core/src/domain/chat/store.ts:762-764 → :707） | 读源码（D2 已订正：原引 :575-580 是 LRU 豁免集） |
| L16 | 撤回后刷新调用点 packages/core/src/domain/chat/useChat.ts:531-534（`getHistory` → `reconcileHistory`）；revoke 后活跃路径由 pi `navigateTree` + label entry 决定、文件序重放（ extensions/taiji/host-internals/src/host-commands.ts:63 起） | 读源码；活跃路径计算入口由 D2 定位 |
| L17 | mobile 壳重连对账入口 ` packages/mobile-renderer/src/shell/app-runtime.ts` 调 `refreshHistory`（或等价入口） | grep + 读源码 |
| L18 | btw 线回放 packages/renderer/src/stores/btw-replay.ts:66-79 经 `getHistory(线 sessionId)` → `store.hydrate`；runtime 侧对 btw 线是注册表取线文件 → 文件直读（ packages/runtime/src/services/session/history-reader.ts:304-305，`resolveBtwThreadFile`，与主会话同一转换链），不经 `ensureProcess`（`ensureProcess` 只在 packages/runtime/src/services/session/session-service.ts:1201 的 `ensureActive` btw 分支） | 读源码（D2 L18b 虚构处置：原「经 ensureProcess」表述删除） |
| L19 | verify-taiji 剧本 runner 契约：`node <script>` 直跑、退出码 fail=1 / degraded=0、`verdict.json` 与 `summary.jsonl` 落 artifactsDir（`.agents/skills/verify-taiji/SKILL.md` §7）；faux 响应脚本支持 `thinking` / `toolCalls` / `text` / `stopReason`（`SKILL.md` §1.1） | 读 SKILL.md（本会话已读，D2 复核） |
| L20 | faux 剧本能产出 `stopReason:'error'` 的 assistant 与无 `responseId` 的 `message_start`（provider 缺 identity fixture 的真机形态） | 探针：faux 实例跑一轮 error step，tee 比对 |
| L21 | ` scripts/render-sampling/lib.mjs` 能采 DOM 形态 + 计算样式 + 截图，并能通过 CDP 取 `Performance` 长任务与 `LayerTree` 合成层数（P1 / G1 判读需要） | 读 lib.mjs + 冒烟 `node scripts/render-sampling/cli.mjs ...` |
| L22 | Vue `shallowRef` 的 `.value` 赋值次数可作为「分区 commit 次数」的对外可观察事实（P2 用 Proxy 包裹 ref 读次数，不改生产代码） | 探针：进程内创建 store，Proxy 计数与 delta 条数比对 |
| L23 | `get_entries(since)` 先 `getEntries()` 再 `findIndex` 再 slice（ node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:503-513） | 读 dist（已核实） |
| L24 | pi `_persist`：首 flush 前缓冲、首次 `openSync(...,'wx')` 全量写、之后每 entry `appendFileSync`（ node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:795-813） | 读 dist（已核实） |
| L25 | 现有 `AggregateTape.vue` 两侧渐隐用 `mask-image`（ packages/ui/src/features/chat/process-aggregate/AggregateTape.vue:131-138）；`useMarkdownStreaming.ts` 已用 rAF 尾节流（`:59-63`、`:146-155`）；`use-turn-trace.ts` 的 `unitMemoDeps` 按块 ref 指纹（`:250`） | 读源码 |
| L26 | ` docs/constraints.json` 结构：`{ _meta, constraints: [{id, summary, scope, authority, dimensions, enforcement}] }`，结构校验 `node scripts/validate-constraints.mjs`；` docs/architecture/data-source-registry.md` #7 登记消息列表 = entry 日志纯函数 | 读文件 + 跑校验脚本 |
| L27 | ` docs/testing/e2e-map.json` 结构：`{ _meta, rules: [{id, summary, scope, layer, assets}] }`，新 e2e 文件须登记（pre-commit `--staged`） | 读文件 + `node scripts/validate-e2e-map.mjs` |
| L28 | 现状：`message.complete` 回合级收尾翻 complete、finalized-rebuild status 规则 2、sealed guard 六处；`isGenerating`（ packages/core/src/domain/chat/store.ts:549-563）及下游 `isActive` / `isLruExempt` / `deriveStatus` / `isWorkingTurn` / `computeIsStreaming` 全以消息级 streaming 为源——新设计全部改为记录派生（见「回合级在途派生点改源」表）；sealed guard 只对 text / thinking 块套用「块闭合即拒」，`tool_call_start` / `tool_call_update` 两处定位已是 toolCallId 锚定（ packages/core/src/domain/chat/effects/finalized-rebuild.ts:197-215），改用 `tool_end` 闭合门控（C#9） | 读源码（D2 L28 / P5 / P5a 已核实） |
| L29 | `Message` 类型字段全集（id / role / content / status / toolCalls / thinking / contentBlocks / usage / timestamp / endedAt / textFinalized / fileChanges / isInterrupted / error / compactionSummary / modelSwitch / branchSummary / customType / display / handoffInstruction / bashExecution / images / details / piEntryId / liveOnly； packages/shared/src/message.ts:704-832）与每个字段的 live / replay 写点对照 | 读源码逐字段列写点 |
| L30 | liveOnly 提示行生成点全集 = `stream_warn`（ packages/core/src/domain/chat/effects/registry.ts:534-541）、停止 / 截断（ packages/core/src/domain/chat/effects/complete-streaming.ts:85-97、:141-157）、崩溃恢复横幅（ packages/core/src/domain/chat/store.ts:1211）；另有一处非 liveOnly 系统行写入点 = mobile 壳动作通知 `appendActionNotice` → `appendSystemNotice`（ packages/mobile-renderer/src/shell/app-runtime.ts:682-684 → packages/core/src/domain/chat/store.ts:1189-1200，无 liveOnly 标记、无帧、无记录）——对账表已补行为 `notice{kind:mobile-action}` 记录（D2 L30 虚构处置） | 读源码（D2 已核实） |
| L31 | 状态主题全集 = `STATE_TYPE_KEY_MAP`（ packages/runtime/src/services/message-bus/message-bus.ts:269-288）+ 载荷派生（ packages/runtime/src/services/message-bus/message-bus.ts:304-307）+ no-key 例外（ packages/runtime/src/services/message-bus/message-bus.ts:327）；对话流内只消费 `occupancy`（ActivityStrip / TurnMeta）与 `subagents`（Agents drawer；SubagentRow 的 isRunning 实为 toolCall status， packages/ui/src/features/chat/SubagentRow.vue:97-98） | 读源码 |
| L32 | `session.skillNotice` / `session.forkNotice` / `session.compacting` 未入 `TOPIC_TABLE` → fallback stream（入 ring、不进快照）；renderer 侧 `useSkillNoticeStream`（ packages/renderer/src/composables/panel/useSkillNoticeStream.ts:1-30）为会话内存态、`useForkNoticeEffect`（ packages/renderer/src/composables/effects/useForkNoticeEffect.ts:1-24）为 transient feed | 读源码 + 重连探针 |
| L33 | `tool_execution_update` → `message.tool_call_update` → `toolCall.output / outputRaw`（翻译 packages/runtime/src/infra/pi/event-adapter.ts:1381；消费 packages/core/src/domain/chat/effects/registry.ts:757）；running 中工具输出在快照侧不可得（闭合后来自 `message_end{toolResult}`） | 读源码 |
| L34 | 图像：user image 段经 attachments 落盘 + segments sidecar 回填（ packages/runtime/src/infra/pi/entry-tree-builder.ts:158-236）；toolResult ImageContent base64 → `toolCall.images` → image-cache（ packages/ui/src/features/chat/ToolResultImages.vue:4-8；写点 packages/runtime/src/services/session/attachment-store.ts:43）；live `message_end{user}` 记录构造时 runtime 能否读到 sidecar segments | 读源码 + 探针：构造记录点读 sidecar |
| L35 | 错误文案双源：live `terminalMessagePatch`（ packages/core/src/domain/chat/effects/complete-streaming.ts:107-141，来源 = `message.complete` 帧 extras.errorMessage）vs replay `assistantReplayError`（ packages/core/src/domain/chat/apply-entry-convert.ts:370-399，来源 = body.errorMessage）；`message_end` 记录带 body 后两侧同源 | 读源码 |
| L36 | bash：`message.bashStart` 写 `executingBash` ephemeral、`bashResult` 构造 `bashExecution` entry、`bashAborted` 只清 ephemeral（ packages/core/src/domain/chat/bash-effects.ts:1-30）；重同步时执行中行可得性依赖 ring 回放 | 读源码 |
| L37 | 变更集：`message.file_changes` / `changeSetInvalidated` 按 messageId 挂载（ packages/core/src/domain/chat/effects/registry.ts:945-961）；replay 侧来自 toolCall 参数静态解析（登记表 #10 双管线）；以 `file_changes` 记录为 live 唯一来源后 live ≡ reload 只差种子路径 | 读源码 |
| L38 | 完成通知族：`COMPLETE_NOTIFY_CUSTOM_TYPES` = subagent-bg-notify / workflow-result / managed-session-notify（ packages/shared/src/message.ts:33-37），均为 custom_message entry（记录）；`pending:*` 与 scheduler 数据 entry 为 type 'custom'（ extensions/universal/pending-notifications/src/index.ts:192-194）→ reducer no-op 不显示；scheduler `*dispatched` 为 display:true custom_message（ extensions/universal/scheduler/src/runtime.ts:449） | 读源码 + grep 词表 |
| L39 | 交接指令行由 user entry 全文等于 `HANDOFF_PROMPT_TEMPLATE` 派生（ packages/core/src/domain/chat/message-turns.ts:262-271）；撤回后无对话流提示行（ui chat 组件内 `revoke` 只出现在动作按钮，无提示行写入）；fork 预览截断属渲染层 | 读源码 + grep |
| L40 | `turn_complete` 记录化前提：`message.complete` 帧由 agent_end 翻译（ packages/runtime/src/infra/pi/event-adapter.ts:433-476），runtime 能判定「aborted 且本回合无 assistant message_end」与 stopReason 截断白名单，取代 core 的 `hasNaturalTurnEnd` 与 `changed` 本地判定 | 读源码 |
| L41 | pi `message_end` 是扩展可替换消息的钩子：`_handleAgentEvent` 顺序 = `await this._emitExtensionEvent(event)` → public `this._emit(event)` → `appendMessage(event.message)`（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:734-753）；message_end 分支构造 `{type, message: event.message}` 交 `emitMessageEnd`，handler 返回 `{message}`（同 role）→ `_replaceMessageInPlace(event.message, normalized)` 原位替换（删除全部键后 Object.assign，对象身份不变）→ public 帧与持久化（ node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:827-836 `message,` 同引用； :812 `JSON.stringify(entry)`）都带新字段 | D5 粘贴 `_replaceMessageInPlace` 定义行与 `_handleAgentEvent` message_end 分支原文（本会话已读 :905-920） |
| L42 | `emitMessageEnd`（ node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js）逐 handler 以 `{...event, message: currentMessage}` 调用，role 不同则 emitError 跳过，返回 `modified ? currentMessage : undefined`；类型 `MessageEndEventResult { message?: AgentMessage }`（ node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1078-1081）；`toJsonEvent` 对非 message_update 事件原样透传（ node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:15-26） | D5 粘贴 runner.js `emitMessageEnd` 原文 |
| L43 | 钩子内 `pi.appendEntry` → `appendCustomEntry` → `_appendEntry`（leafId 前移， node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:815-820）→ 同步 `_emit({type:"entry_appended", entry})`（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:2685-2691），先于 public `message_end`；副作用 = 后续 `appendMessage` 的 parentId 指向该 custom entry（破坏 L44 的直系关系）→ **本设计不采用 custom entry 通道**（零 custom entry） | D5 粘贴 :2685-2691 与 :815-820 原文 |
| L44 | `appendMessage` 的 `parentId = this.leafId`（ node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:827-836）；首 turn 的 assistant parent = 本 run 的 user entry（user 在 runLoop 内 `message_end{user}` 后 append；`declareToolChanges` 的 system 与 `_recordSelection` 的 model_change 都早于 user），后续 turn 的 assistant parent = 上一 toolResult / steer user entry | D5 探针：三形态 run 的 session 文件 parentId 链核对 |
| L45 | `agent_end` 事件：agent-loop `emit({type:"agent_end", messages: newMessages})`（ node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:152、:182、:207），`newMessages = [...initialMessages]` 含 prompt user / system 消息（:44-52）+ 循环内 push 的 assistant / toolResult；agent-session 先 `emit({type:"agent_end", messages: event.messages})`（同一数组引用）再 public `_emit({...event, willRetry})`（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:736、:868-869）→ 钩子内对消息对象原位写的 `taijiEntryId` 随 public 帧序列化；`ctx.sessionManager: ReadonlySessionManager`（ node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:223）暴露 `getBranch(fromId)` / `getEntry(id)`（ node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1062、:1008） | D5 探针：faux 实例 agent_end 钩子写 `taijiEntryId`，tee 比对 public agent_end 帧含该字段且对象身份查找命中；核实 ReadonlySessionManager 类型面 |
| L46 | msg-id-mapper `input` 钩子提取 clientUuid（ extensions/taiji/host-internals/src/msg-id-mapper.ts:69-71）；原设计「user `message_end` 替换钩子把 `taijiMsgId = clientUuid` 写入消息体」未落地并随 ADR-0209 ③ 退役（不存在替换钩子）——现行 = `pi.appendEntry('taiji.client-msg-id', {clientUuid, userEntryId})`（ msg-id-mapper.ts:204，U1 恢复写入，C-data-30）；读者维持 entry-tree-builder `buildClientUuidMap(customDataEntries)`（ packages/runtime/src/infra/pi/entry-tree-builder.ts:210、:236），不改读 `message.taijiMsgId` | D5 核实 clientUuidMap 全部读者清单 |
| L47 | scripts/render-sampling/lib.mjs 无 longtask / LayerTree 采集，计算样式仅 4 属性（ scripts/render-sampling/lib.mjs:140-161）→ P1 / G1 / G3 判读需 lib 扩展（CDP `Performance.getMetrics` TaskDuration / `PerformanceObserver` longtask / `LayerTree.enable` + 可配置 styleProbes），Electron 42 CDP 域可用性待真机探针 | D5 探针：dev 实例上 `LayerTree.enable` 与 `Performance.getMetrics` 可达性 |
| L48 | revoke reply 前 label 已落盘：`navigateTree` await 内 `appendLabelChange` → `_appendEntry` → `_persist` 同步 `appendFileSync`（ node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:812）； extensions/taiji/host-internals/src/host-commands.ts:63-69 注释「reply 前树变更 + 落盘完成」→ 新设计 revoke 后快照由 runtime 在编排内主动广播新 epoch（不依赖 renderer 读文件时序） | D5 探针：revoke 后立即 tail 文件见 label entry |
| L49 | 探针运行 cwd = packages/core（`cd packages/core && node --import tsx probes/chat-log/*.mts`）可解析 `@taiji/core` / `@taiji/shared`（D2 E2：仓根只能文件路径直载、不解析 `@/` 别名）→ 探针不 import renderer / mobile 别名模块，S4 对 mobile / btw 只做静态扫描 | D5 冒烟：一条探针在 packages/core cwd 下跑通 |
| L50 | user 记录构造时 segments sidecar 可读性：`session.writeSegments` 与 pi 回显 `message_end{user}` 先后未探针（D2 L34）→ 设计 = runtime 构造记录时读 sidecar，缺失则 warn + 文本形态，下次种子 / 快照修正 | D5 探针：faux 带 skill 段 prompt，比较 sidecar mtime 与 message_end 到达时刻 |
| L51 | `_recordSelection` 观察钩子可行性（重审触发时才实施）：`agent_start` 钩子读 `ctx.sessionManager.getBranch()` 尾部 model_change entry diff → `pi.sendMessage({role:"custom", customType:"taiji:model-change-observed", display:false}, {triggerTurn:false})` → runtime 映射为 model_change 记录；代价 = 每次切换一条 custom_message entry | D5 仅在重审触发时核实 `agent_start` 时点 `_recordSelection` 已执行（ node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:1344-1348） |

## 虚构论据处置（协议规则 5：虚构写明处置并删除依赖它的方案分支）

| 编号 | 虚构内容 | 依赖它的设计分支 | 处置 | 替代依据 |
|---|---|---|---|---|
| L12a | 「appendModelChange 四处都经 host-internals taiji:model-select 分诊」（该分诊通道已随 ADR-0209 退役，产帧文件 `event-interpreter-model-change-record.ts` 一并删除） | api.md 登记表 model_change 行（覆盖全部 model_change） | 删除「覆盖全部」表述；现行口径 = model_change 无扩展转发，pi appendModelChange 落盘 entry 后经尾读确认（`buildSnapshotMessages`）与历史窗口（`liftHistoryToEntries`）两路喂 core `dispatchModelChangeEntry`（api.md 登记表 model_change 行），不新增观察钩子 | L12 / L12a；ADR-0209（filelog-retire） |
| L13a | 「pi 每事件双发：text_delta 与 message_update 各一行」 | G4 性能论据、U6 指标 ③「runtime 每百条 pi 事件 JSON 解析行数 ≤ 前的 50%」、对 perf §4 第 1 条的引用 | 删除该论据与指标 ③；本树文档不再引用「解析减半」；P1 预期同步修改 | L13 / P7（wire 只有 message_update 一行） |
| L18b | 「history-reader 对 btw 线走 btwService.ensureProcess」 | 开关与状态转移表 btw 行、论据 L18 | 改为「注册表取线文件 → 文件直读，与主会话同一转换链」；`ensureProcess` 只在 `ensureActive` btw 分支；btw-replay.ts 头注漂移登记为顺手修复项 | L18 / L18b / L18c |
| L30 | 「appendSystemNotice 无生产调用点」 | 对账表「liveOnly 提示行生成点全集」、G9「已逐类登记」 | 对账表补 mobile 动作通知行，归类为 `notice{kind:'mobile-action'}` 记录（新增 C→R RPC `notice.append`，保持现状「断线重连保留」语义） | L30（ packages/mobile-renderer/src/shell/app-runtime.ts:682-684 写入点） |
| P9a | 「对账表已完备（对话流能显示的一切内容逐类登记）」 | G9 验收锚、R2 机检范围 | 补 mobile 动作通知行；`message_end{system}` 登记表行改为「不跳过、入日志（reducer no-op 不显示）」并在 log-runtime 枝交付（C#5） | L30 / P9a |
| P11a | 「session.restored 只承担显示，可退役并入 notice」 | api.md 退役行、U4 | 撤回退役：`session.restored` 留 ring 承担 revive / 重订阅（useMessageEffects clearRespawnPending + 重订阅），`notice{kind:'pi-respawn'}` 由该帧派生 | P11a / P11 |
| P12 | 「turn_start 时点 getLeafId() 指向刚追加的 user entry」 | U3 读法、开关表「首次 hydrate · 工具通道」行 | U3 作废；替代 = user `message_end` 替换钩子写 `taijiMsgId = clientUuid`（无标记时 `m-<uuid>`），零 custom entry | P12 / L41 / L46 |

## 未核实风险处置（fact-check.md「未核实风险」10 条）

| 编号 | 风险 | 处置 | 新 L 条目 / case |
|---|---|---|---|
| N1（L21） | render-sampling 无 longtask / LayerTree 采集、计算样式仅 4 属性 | 改设计 + 升级为待核事实：GPU 枝先扩展 lib（CDP Performance / LayerTree + 可配置 styleProbes）并真机验证 CDP 域；P1 / G1 / G3 判读口径按扩展后定义 | L47；G1 前置 |
| N2（P14） | 指标 ① ④ 采集通道缺失 | 同 N1（P14 与 L21 同题） | L47 |
| N3（L16 补充） | revoke reply 前 label entry 是否已对文件直读可见 | 改设计 + 升级：revoke 后快照由 runtime 在 RevokeOrchestrator 成功后主动广播新 epoch（不依赖 renderer 读文件时序）；label 同步 appendFileSync 事实交 D5 | L48；S1 |
| N4（E2 边界） | 探针从仓根直载含 pinia / `@/` 别名模块不可解析 | 改设计 + 升级：core / runtime 探针以包目录为 cwd 运行，只 import 纯模块；S4 对 mobile / btw 入口只做静态扫描 | L49；S4 命令改 cwd |
| N5（P3c） | 其余 provider abort 路径是否复用同一 output 对象 | 风险消除：新 bind 不依赖 timestamp / responseId（L41～L46） | — |
| N6（L34） | live `message_end{user}` 构造时 segments sidecar 是否已可读 | 保留 + 升级：runtime 构造记录时读 sidecar，缺失 → warn + 文本形态，下次种子 / 快照修正 | L50 |
| N7（P1a） | tool 记录 seq = 发布序，可晚于其后 pi 事件 | 改设计：顺序门控豁免（契约要点 4、开关表行、C8） | C8 |
| N8（L12a / P8a） | 静默追加的 model_change / label / thinking_level 与不消费事件 | model_change 登记取舍（显式不做）；label（setLabel）与 thinking_level 登记为 reducer no-op 记录；`summarization_retry_*` / `queue_update` 登记为「不消费」类目 | 登记表 + R2 三类判定 |
| N9（P9a 第二项） | `message_end{system}` 被跳过 | 改设计：不跳过、入日志（reducer no-op 不显示） | log-runtime 枝；R1 / R2 |
| N10（P10） | U9 未采纳时含图快照经 reply 路径重复出站（守卫只挂 publish） | 改设计：出站守卫扩展到 reply 路径（perf-batch 枝，非功能表新增行）；U9 本身仍待用户裁决 | 非功能表「reply 路径出站守卫」 |

## D2 处置表（21 条设计缺陷提示逐条处置；处置三选一：采纳修订 / 登记取舍 / 托管定稿）

| 编号 | 提示摘要 | 处置 | 落点 | 备注 |
|---|---|---|---|---|
| A#1 | `doGetHistory` 纯文件窗口读、不调 `ensureRestored`；api.md 挂点「先 ensureRestored 再种子」与事实相悖 | 托管定稿 | api.md 挂点「快照切 W」「冷启动种子」行；design.md 开关表新增「查看离线会话」行；log-runtime 枝目标；C9 | 种子时点 = session 激活 / reattach 路径（`ensureActive` / `runStartupReattach`）；`session.history` 只从日志切，未激活 session 走 epoch 0 文件直读快照（无水位语义） |
| A#2 | `entry_appended` 还覆盖 boundary draft 的 custom_message / context_edit / compaction 与 `_omitRecoveryAttempt` | 采纳修订 | api.md 登记表 custom 行、显式排除项；R1 | 登记表按 entry 类型逐型登记；R1 排除项按类型显式列出 |
| A#3 | tee 采样与 logger 逐行原样写铁律冲突 | 托管定稿 | 撤销 P3 case、U5 改「不做」、api.md 删除 `TAIJI_CHAT_LOG_TEE_SAMPLE_N`、perf-batch 枝去掉 tee 采样、显式不做表新增行 | logger 铁律优先；重审触发 = tee 体积成为磁盘 / IO 问题且有采样不丢记录证据的方案 |
| A#4 | `session.restoreFailed` 无 runtime 生产点 | 采纳修订 | api.md 协议帧退役行、notice 行、挂点行删除 restoreFailed | `notice{pi-respawn}` 只剩 `restored` 一个来源 |
| A#5 | `appendCustomEntry` flush 语义措辞 | 采纳修订 | api.md「pi 会话文件新增字段」节原子性语义 | 改为「已 flush 的 session 同步 appendFileSync；首 flush 前缓冲至首条 user / assistant 消息」 |
| A#6 | L11「五类 role」措辞；agent-session.js 引用 :2680-2690 应为 :2685-2691；session-message-handler.ts 引用 :970-1012 应为 :971-1019 | 采纳修订 | design.md L06 / L11；api.md 登记表 custom 行与挂点行 | 全部行号与措辞订正 |
| B#4 | 行号漂移：upstream-facts 引 AGENTS.md:125 处应为 :133；L15 引 store.ts :575-580 应为 hydrate 入口 :707 / :762-764 | 采纳修订 | design.md L15；upstream-facts 由宿主回写（本任务不改该文件） | 已按宿主订正后的 upstream-facts 采用 |
| B#1 | L18b 虚构：history-reader 对 btw 线是文件直读 | 采纳修订 | design.md L18、开关表 btw 行；api.md 挂点 | packages/renderer/src/stores/btw-replay.ts:5-6 头注漂移登记为 resync-entries 枝顺手修复项 |
| B#2 | mobile 重连对账是 `App.vue` connected watch 直调，不经 `registerAuxiliaryRefresh` | 采纳修订 | design.md 开关表 mobile 行、resync-entries 枝目标；acceptance.md S4 场景 | 两条路径都走同一快照入口；S4 断言改为核对直调入口 |
| B#3 | `constraints.json` `_meta.fields.dimensions` 只列 6 值、实装 14、校验不校验枚举 | 登记取舍 | 树形拆分 log-core 枝「顺手修复项」 | 不扩本树范围：只补 `_meta` 文档值，不改校验脚本；重审触发 = 新增约束 dimensions 写错值未被拦截时 |
| C#1 | wire 无独立 text_delta、无双发 | 托管定稿 | 虚构处置表 L13a；design.md L13、U6 指标 ③ 删除；acceptance.md P1 | 本树文档不再引用「解析减半」 |
| C#2 | P12：`turn_start` 先于 user entry append；msg-id-mapper 无零命中检查 | 托管定稿 | U3 作废；虚构处置表 P12；bind 重设计（契约要点 6、api.md bind 帧 / 文件字段节、acceptance I1～I3、开关表 durable key 行） | 替代 = message_end 替换钩子写 `taijiMsgId`（L41～L46） |
| C#3 | P3a：faux 下 start≠end timestamp、多轮共享 timestamp | 托管定稿 | U1 作废；虚构处置表（C#2 同落点） | timestamp / responseId 不参与任何 join |
| C#4 | L12a：`_recordSelection` 的 appendModelChange 不发 model_select | 登记取舍 | api.md 登记表 model_change 行；design.md 开关表「`_recordSelection` 静默 model_change」行、显式不做表 | 二选一取「登记为激活后 live 不可得」；重审触发 = pi-virtual 会话切换行 live 缺失被报告；L51 为届时补观察方案 |
| C#5 | P9a / L30：mobile 动作通知行未登记且会被 applySnapshot 抹掉；`message_end{system}` 现被跳过 | 采纳修订 | api.md 对账表新增 mobile 动作通知行（`notice{mobile-action}` 记录，新增 `notice.append` RPC）、登记表 system 行改「不跳过」；design.md 开关表 system 行、R2 / R3；log-runtime 枝 | mobile 行取 C→R 通路（保持「断线重连保留」语义）；system 入日志但 reducer no-op 不显示 |
| C#6 | P5a：isGenerating 族全以消息级 streaming 为源 | 采纳修订 | design.md「回合级在途派生点改源」表（9 行）；L28 改写；log-core 枝目标 | 每个派生点写明新来源记录（`turnInFlight` / 末块闭合 / occupancy 交叉校验） |
| C#7 | P11a：`session.restored` 承担 revive / 重订阅 | 采纳修订 | api.md 退役行改口；U4 / U7 裁决列回写 | ring 保留 `session.restored` 等生命周期帧，只把 chat 事实记录移出 ring；notice 由帧派生 |
| C#8 | P6：`message.text_delta` 退役会断 subagent-tee 流式路径 | 采纳修订 | api.md 退役行、perf-batch 枝目标、显式不做表新增行；U7 结论回写 | `message.text_delta` 仅为 subagent-tee 路径保留（B2 chunk 契约），主会话走 delta_batch |
| C#9 | P5：sealed guard 不能一刀切套到 tool 记录 | 采纳修订 | 契约要点 5 / 7、回合级改源表 sealed guard 行；开关表「运行中工具块」行；新增 C8 | 工具尾窗门控 = toolCallId 锚定 + tool_end 闭合 |
| C#10 | P1a：tool 记录 seq = 发布序 ≠ pi 事件序 | 采纳修订 | 契约要点 4 顺序门控豁免；开关表「tool 记录」行；api.md 日志本体原子性措辞；C8 | tool 记录按 key 幂等 upsert，不进待缺缓冲；turn_complete 恒在其后 |
| C#11 | P8a：对账基线缺「不消费」类目 | 采纳修订 | api.md 登记表新增「不消费」类目行（summarization_retry_* / queue_update）；R2 机检三类判定 | 映射 / 显式排除 / 不消费 三类 |
