# API 文档（交付物自身的对外接口）

本文写「我们提供什么」：文件即日志底座对外暴露的 RPC / 协议帧 / 配置 / 存储形态 / 挂点。宿主（pi、message-bus、Vue store）给我们的东西长什么样、依据在哪，由 D2 写进 `fact-check.md`。wire 名沿用现行分支已有名字优先；新增字段与术语首现即定义。行号标注约定同 design.md：「亲核」= D1 本次读过该行；「待 D2」= 引自原运行文档。

## 命令

本节「命令」= WS RPC（Client → Runtime request，`ClientMessageMap` 登记；同名 reply，`ServerMessageMap` 登记）。不新增 slash 命令。

### RPC 一览（按沿用 / 扩展 / 新增 / 退役分类）

| 类别 | RPC | 说明 |
|---|---|---|
| 沿用 | `body.subscribe`、`client.ack` | 契约不变（交互层，ADR-0205 / ADR-0206）；`client.ack` 的语义在本文补全书写（评审 P2-9） |
| 沿用（前置条件改写） | `notice.append` | 语义沿用（移动壳动作通知 → `notice` 记录）；前置条件由「日志已建立」改写为「会话尾读状态已建立」，reply 字段按下方行补齐 `sessionId`（接口簇 V-42） |
| 扩展（字段变更） | `session.history`、`session.subscribe`、`session.logDump` | 请求 / reply 字段按下方三行变更 |
| 新增 | 无 | 快照拉取复用 `session.history`，不另开入口 |
| 退役 | 无 | — |

| RPC | 方向 | 请求 payload | reply payload | 语义 |
|---|---|---|---|---|
| `session.history`（复用，reply 字段变更） | C → R | `{ sessionId, cursor?, limitTurns?, maxBytes?, reason? }`（请求保留可选 `reason`：chat-log T-c 重同步诊断，宿主裁决沿用 2026-12-01） | 两种形状。无 `cursor`（快照形态）：`{ sessionId, messages: Message[], lastModel?, truncated, loadedTurns, totalTurnsEstimate, watermark, pathVersion, leafEntryId, windowStartOrdinal, inflight: InflightSnapshot, pending: Message[], notices: NoticeRecord[], fileChanges: FileChangeRecord[], noticeDiagnostics? }`（[chat-flow-v2 M3] `lastModel?` = 窗口前最近一条 model_change 的生效模型 `{provider, modelId}`，模型切换行 reducer 基线；缺省 = 窗口前无切换记录或窗口不含 model_change）；带 `cursor`（前缀翻页形态，文件直读）：`{ sessionId, messages, truncated, loadedTurns, totalTurnsEstimate, watermark, pathVersion, windowStartOrdinal, inflight, prepend: true }`——不带 `leafEntryId` / `pending` / `notices` / `fileChanges` / `noticeDiagnostics` | 快照 = 活跃路径窗口折叠 + 在途 + 待确认 + 提示记录 + 变更集记录，四层一次给出。请求会话不在场（未知 id / 已销毁，`sessionExists` 在场判定 = lifecycle 在册 ∨ 磁盘扫描可发现 ∨ btw 域登记在案——重启后由 rebuildFromDisk 重建、用户续问才重新附着的 btw 线在登记在案即放行，[prune A1-3/RV2-7]）→ 错误 reply（`sendError` 形态，错误码 `session_not_found`，details `{ sessionId }`），不建立尾读状态（[prune A1-3]）。快照装配期间文件读失败 → 错误 reply（错误码 `session_log_unreadable`，文案含下一步恢复动作，[prune B5-2/RV-14]），不回成功空快照，消费方保留上一良好状态。`watermark` = 文件尾序号（序号 = entry 在会话文件中的行位置，从 0 起）。`pathVersion = { instance, n }`：instance = runtime 进程实例 id，n = 该会话活跃路径变更计数。`leafEntryId` = 活跃路径叶子 entry id（仅快照形态）。`windowStartOrdinal` = 窗口首条的序号。`noticeDiagnostics?` = 快照 notices 段字节预算裁剪的显式诊断，缺省未裁剪（仅快照形态）。`limitTurns` / `maxBytes` 只能收窄窗口：非有限 / 非正 / 超默认预算的取值在选窗入口回落默认预算（[prune B6-2] 钳制）。`prepend=true` 时 `messages` 是 `cursor` 之前的一页（前缀段），`watermark` 与 `pathVersion` 不变。reply 由快照装配的同步段产出并即时回复（活跃路径暂按文件尾）；leafId 核对在其后的异步段，判定导航时另推 `session.snapshot`（design.md「快照装配」）。退役字段：`epoch`、`anchorEntryId` |
| `session.subscribe`（复用，请求与 reply 字段变更） | C → R | `{ sessionId, fromOrdinal?, fromSeq?, reason? }`（`fromOrdinal` = 文件序号回放位，对话事实；`fromSeq` = ring 传输 seq 回放位，非对话帧缺口判定（ADR-0205），与文件序号无关；`reason` = 重同步诊断，chat-log T-c） | `{ sessionId, messages: Message[], lastModel?, truncated, loadedTurns, totalTurnsEstimate, windowStartOrdinal, watermark, pathVersion, leafEntryId, inflight: InflightSnapshot, pending: Message[], notices: NoticeRecord[], fileChanges: FileChangeRecord[], noticeDiagnostics?, snapshot: ServerMessage[], stateSnapshot: ServerMessage[], lastSeq, gap: boolean, entries: ConfirmedEntry[] }`——快照字段与 `session.history` 无 `cursor` 形态同源（同一装配单点，`lastModel?` 同语义 [chat-flow-v2 M3]），另带 ring 回放三段（`snapshot` / `stateSnapshot` / `lastSeq`）与 `gap` / `entries` | `entries` = 文件中序号 > `fromOrdinal` 的活跃路径 entry（首订无 `fromOrdinal` 时取当前窗口全部）；直接读文件，不经 ring。`gap=true` 仅当 `fromOrdinal` 早于当前窗口起点，此时 `entries` 为空、消费方改取整张快照。`snapshot` = ring 内非对话生命周期帧（现状保留）。`notices` / `fileChanges` 与 `session.history` reply 同字段同语义；`noticeDiagnostics?` 同上沿用。请求会话不在场（未知 id / 已销毁）→ 错误 reply（错误码 `session_not_found`），与 `session.history` / `session.logDump` 同一道在场判定，不建立尾读状态（[prune A1-3/RV-7]）；快照装配期间文件读失败 → 错误 reply（错误码 `session_log_unreadable`，文案含下一步恢复动作，[prune B5-2/RV-14]），不订阅、不回成功空快照。退役字段：`records`、`epoch` |
| `session.logDump`（复用，语义变更） | C → R | `{ sessionId, sinceOrdinal? }` | `{ sessionId, watermark, pathVersion, leafEntryId, cursor: number, confirms: ConfirmedEntry[], pending: Message[], aliases: { entryId, key }[], notices: NoticeRecord[], fileChanges: FileChangeRecord[] }` | 导出尾读器状态：游标字节偏移、确认序列（序号 > sinceOrdinal 的文件物理行全集，含非活跃分支）、待确认消息、键别名表、提示记录与变更集记录（与 `session.history` reply 同字段同语义；导出原始内存状态，不经快照段字节预算裁剪）。请求会话不在场（未知 id / 已销毁）→ 错误 reply（`sendError` 形态，错误码 `session_not_found`，details `{ sessionId }`），与 `session.history` 同一道在场判定（[prune A1-3]）。文件读失败 → 错误 reply（错误码 `session_log_unreadable`，文案含下一步恢复动作，[prune RV-9/RV-14]），绝不回成功空 confirms。供 F-R1「确认序列 ≡ 文件行」对照与 F-T1 诊断；只读，正文原样（调用方负责脱敏）。超阈值行遵守 `ConfirmedEntry` 契约，省略 `entry` |
| `body.subscribe`（沿用） | C → R | `{ sessionId, key, contentIndex }` | `{ sessionId, key, contentIndex, type, from: 0, text, closed }` | 按需拉取某块正文；reply 带 `sessionId`（对齐出站约束）并为 `from:0` 全量体，此后该连接的 `message.delta_batch` 携带该块 delta；`closed=true` = 块已闭合或所属消息已定稿（ADR-0205 偏差 ③） |
| `client.ack`（沿用，无 reply） | C → R | `{ sessionId, watermark: number }` | — | 消费方每应用一批推进水位的 seq 帧回报一次。**watermark 取值源 = `SubscriptionState.lastSeenSeq`（总线 seq，传输簿记，与文件序号无关）**。runtime 出站层据此判定消费方滞后并合并同块 delta：上一条批产生时的 record seq 位置 > 已回水位即扣留；被扣留的批可能晚于其后同拍发布的记录出站，正确性由确认权威体 + 消费方偏移门保证（ADR-0206 偏差 ②）。连接未订阅的会话 / 未知或已销毁会话的 ack → warn + 忽略，不在合并器建滞后簿记（[prune A2-2]；簿记只在会话在册订阅上维护，会话清场时回收） |
| `notice.append`（沿用，前置条件改写） | C → R | `{ sessionId, kind: 'mobile-action', text, details? }` | `{ sessionId, key, afterOrdinal }` | 移动壳动作通知 → runtime 产 `notice` 记录并发布；只允许 `mobile-action` 一种 kind。**前置条件**：会话尾读状态已建立（runtime 已持有该会话的尾读游标与尾序号）；不满足 → 拒绝，错误 reply（`sendError` 形态，错误码沿用现行 `NOTICE_APPEND_LOG_UNAVAILABLE`：packages/runtime/src/transport/session-message-handler.ts:1361）。reply 带 `sessionId`（对齐「所有 runtime → 前端消息带 `sessionId`」出站约束，接口簇 V-42）；`afterOrdinal` 取当前水位（锚定兜底规则同 `NoticeRecord`） |

共享类型（建议新增，`packages/shared/src/protocol.ts`）：

- `ConfirmedEntry = { ordinal: number, entryId: string, key?: string, entry?: PiEntry, type?: string }`——一条确认。`key` = 实时消息 key（runtime 在 `message_start` 分配的 `a-<uuid>` / user 的 `u-<clientUuid>` / 无标记工具直发的 `m-<uuid>`），仅在该 entry 与一条实时消息配对成功时存在。`entry` 省略 = 该行超过尾读字节阈值 `TAIL_READ_INLINE_MAX_BYTES`（256 KB，代码常量），此时必带 `type`（entry 的 `type` 字段，由行首正则取得，不进 `JSON.parse`），消费方经现有索引按需读正文（history 窗口读取路径，不新增 RPC）。超阈值行与 `message_end` 弱匹配命中时 `key` 存在、`entry` 省略。
- `InflightSnapshot = { state?: 'known-empty' \| 'known-present' \| 'unknown', openMessages?: { key, role, timestamp? }[], blocks: InflightBlock[], tools: InflightTool[] }`——在途三态：`known-empty` 清空本地在途层；`known-present` 用本段替换；`unknown`（新 runtime 未见过 `message_start`）保留本地在途层。协议类型中 `state` / `openMessages` 可选（`protocol.ts` 同构）；runtime 出站侧恒填完整对象，字段缺省时的防御性填充 = `known-empty` / 空数组。`openMessages` 含零块占位（`message_start` 已开、尚无 delta）。[thinking-time-fix] 时间字段为可选新增：`blocks[].startTime`（thinking_start 帧出站盖章；tracker 不从 delta / batch 帧回退起点）、`blocks[].endTime`（block_end 帧出站盖章）、`tools[].startTime`（tool_call_start 帧出站盖章）、`openMessages[].timestamp`（message_start 帧出站盖章）——快照是切回会话的唯一时间事实来源，runtime 盖章、core 重建只搬运；`tools` 无 `endTime`（快照只携带运行中工具，结束事实由 tool_call_end 的 entry 持久化承载）；缺省 = 旧 runtime 快照，显式表达「未知」，消费方禁止回退当前时刻。
- `NoticeRecord = { key, kind, text?, variant?, details?, afterOrdinal }`、`FileChangeRecord = { key, status, … }`——提示记录形态沿用原运行，去掉 `seq` / `epoch`，`notice` 增 `afterOrdinal`（挂载在哪条确认之后）。锚定消息尚未确认（无序号）时 `afterOrdinal` = 当前水位，即挂到当前持久层尾部，不随后续确认重定位（前提簇 PR-02）。

### entry 类型登记（pi 会话文件 12 种 type，确认路径按此对账）

口径 = node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:128 的 `SessionEntry` 联合 11 种，加文件首行 `type:"session"` 的 header 共 12 种 type 字面量；没有 `bash_execution` 这个 entry 类型（接口簇 I-07 / V-41）。F-R2 ① 的三方对账（pi 落盘类型 ↔ reducer case ↔ 确认路径）以本表为设计侧底稿。

| type | 形态要点（`session-manager.d.ts` 各接口） | 尾读确认路径 | 配对 |
|---|---|---|---|
| `session` | 文件首行 header（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:697-704），`id` = 会话 id；`getEntries()` 把它过滤掉（`:1108`） | 不进尾读序号（首行除外）；`id` 作日志身份；尾行是 header 时不传 `get_entries.since` | 不配对 |
| `message` | `{ type, id, parentId, timestamp, message }`；`message.role` 含 user / assistant / toolResult / system / bashExecution | user / assistant / toolResult 行配对后带 `key`；`role:"bashExecution"` 行（pi 静默追加，不发 `message_end`：node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3102 / `:3130`）与 `role:"system"` 行（同静默追加面，无 live `message_end` 常态）不进配对、不进未配对缓冲，尾读器直接发 `message.entry_appended{ordinal, entryId, entry}` | user / assistant / toolResult 按 role + 摘要配对（配对谓词词表 `PendingRole` 含 system）；bashExecution / system 不配对 |
| `custom_message` | `{ type, customType, content, display, details?, id, parentId, timestamp }`——无 `message` 字段、无 `role`（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:947-957） | 有 live 对应（`message_end` role `custom`）时配对；无 live 对应时直接发 `message.entry_appended` | 按 `customType` + `{customType, content}` 摘要配对 |
| `custom` | `{ type, customType, data?, id, parentId, timestamp }`（含 U1 恢复后的 `taiji.client-msg-id` 映射行） | 直接发 `message.entry_appended{ordinal, entryId, entry}`；reducer no-op（见 packages/core/src/domain/chat/apply-entry.ts:775） | 不配对；`parentId` 断链判定把它算作链环 |
| `compaction` | `{ summary, firstKeptEntryId, tokensBefore, details?, usage?, fromHook?, systemMessage? }`（实测 188～233 KB，阈值以下全文） | 直接发 `message.entry_appended` | 不配对 |
| `label` | `{ targetId, label }`，`parentId` = 导航后的叶子（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1038-1046） | 直接发 `message.entry_appended`；其到达即断链检测的触发点 | 不配对 |
| `model_change` | `{ provider, modelId }`（含 `_recordSelection` 路径） | 直接发 `message.entry_appended` | 不配对 |
| `thinking_level_change` | `{ thinkingLevel }` | 直接发 `message.entry_appended` | 不配对 |
| `session_info` | `{ name? }` | 直接发 `message.entry_appended`；reducer no-op | 不配对 |
| `context_edit` | `{ targetId, replacement }` | 直接发 `message.entry_appended`；reducer no-op | 不配对 |
| `branch_summary` | `{ fromId, summary, details?, usage?, fromHook? }` | 直接发 `message.entry_appended` | 不配对 |
| `usage` | `{ kind, provider, model, usage, note? }`（`appendUsage`：node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:864-878；D1 清单漏列，接口簇 V-46） | 直接发 `message.entry_appended` | 不配对 |

任一 type 的单行字节数超过 `TAIL_READ_INLINE_MAX_BYTES` 时，确认帧退化为 `{ordinal, entryId, type}`（无 `entry`）。

### 协议帧（Runtime → Client push，按沿用 / 扩展 / 新增 / 退役分类）

| 类别 | 帧 | 字段与语义 |
|---|---|---|
| 扩展（新增 timestamp） | `message.delta_batch` | `{ sessionId, seq?, deltas?, progress?, timestamp? }`，每 event-loop 拍一帧（progress-only 批按字数阈值 32 跨拍合并，thinking-liveness），偏移门控（ADR-0205）；`progress[].chars/bytes` 为块内累计值；`seq` 是传输簿记，仅供 `client.ack` 与出站合并，core 对话规则不读；提示可丢。`timestamp` = 出站盖章（[thinking-time-fix]）：合并帧不经 `interpreter.send`，由 delta-batch 合并器拍尾 flush 自盖（拍尾时刻，非首条 delta 时刻）；多副本投递 / 扣留释放的副本以投递 / 释放时刻重盖（尾读器观察帧戳 = 拍尾戳），core 建块起点在无 thinking_start 登记时读它回退 |
| 沿用 | `message.tool_call_update` | `{ key, toolCallId, outputTail, outputRawTail? }`，运行中工具输出尾窗；按 `toolCallId` 幂等更新（`closedTools` 门控），宿主已在待确认层/持久层照常应用运行态，toolResult 确认帧到达后以其为权威覆盖 [m2] |
| 沿用 | `session.restored` / `session.exited` 等生命周期帧、`occupancy` / `subagents` 等状态主题 | 留 ring / stateSnapshot，承担 revive 与重订阅 |
| 扩展 | `message.message_end` | 原载荷 + `{ key, ordinal?, entryId? }`；− `seq` / `epoch` / `durableKey`。同拍配对成功时带 `ordinal` 与 `entryId`，且 `entry` 替换为文件 entry（即确认，消费方按规则 2 直接进持久层）；未配对时无 `ordinal`，消费方按规则 3 进待确认层 |
| 扩展 | `message.notice` | + `afterOrdinal`；− `seq` / `epoch`。提示记录挂载位置；锚定消息尚未确认时 `afterOrdinal` = 当前水位（挂到当前持久层尾部） |
| 扩展（降为提示帧） | `message.message_start`、`message.block_end`、`message.tool_call_start`、`message.tool_call_end`、`message.thinking_start`、`message.thinking_end` | − `epoch`；保留传输用 `seq?`（仅供 ack/合并）；不进对话事实 ring、不比较顺序；只影响瞬态显示，权威体 = 确认的 entry。`tool_call_*` 的 `key` = toolCallId，`hostKey` = 所属 assistant 的 live key。[thinking-time-fix] 本行各帧 payload 新增可选 `timestamp` = 出站盖章（pi 事件不带时间〔实装锚点 node_modules/@earendil-works/pi-ai/dist/types.d.ts:625-653〕，runtime 帧出站时刻是最接近发生时刻的事实；每帧族单点盖章：词表帧在 `interpreter.send` 词表盖章、`delta_batch` 在合并器拍尾 flush 自盖；多副本投递 / 扣留释放副本以投递 / 释放时刻重盖；消费方禁止把缺省回退为当前时刻）。`thinking_start` 契约 = `{ sessionId, thinkingId?, contentIndex?, timestamp? }`、`thinking_end` = `{ sessionId, timestamp? }`（此前 Record 占位，契约已立）；`message.thinking_delta` / `message.text_delta` 逐条 delta 帧恒折算进 `message.delta_batch`（`flushBefore` 保证流结束帧不越过未冲刷尾批），时间随批帧 `timestamp` 承载。生产 filelog 路径 core 消费 `thinking_start` 登记建块起点（取用序 = 登记戳 → 建块帧戳），`thinking_end` 维持丢弃——闭合以 `block_end` 为准 |
| 扩展（降为提示记录） | `message.turn_complete`、`message.file_changes`、`message.bashStart`、`message.bashAborted` | − `seq` / `epoch`；按自身 key 幂等（turnKey / hostKey / bashKey） |
| 扩展（session 级失效信号，非记录） | `message.changeSetInvalidated` | − `seq` / `epoch`。**不是提示记录**：帧只有 `{sessionId, reason}`（无 hostKey、无记录键），core `applyFileLogHint` 直接 `markChangeSetsSuperseded`（会话内非 resolved 变更集卡全推 superseded）；不落记录、不进快照（尾读器跳过该帧，无记录语义），重载后变更集状态由 `file_changes` 记录 + 工作区真值重算 |
| 新增 | `message.entry_appended` | `{ sessionId, ordinal, entryId, type?, key?, entry? }` = 一条确认，两种形态。**正常（单行字节数 ≤ `TAIL_READ_INLINE_MAX_BYTES`，256 KB）带 `entry`**：用于非消息类行（custom / custom_message 无 live 对应 / compaction / label / model_change / thinking_level_change / session_info / context_edit / branch_summary / usage）、`message.role:"bashExecution"` 行、晚到的待确认行（带 `key`，消费方按 key 把待确认层同一条移入持久层）。**超阈值（> 256 KB）只带 `{sessionId, ordinal, entryId, type}`**，`entry` 省略、不进 `JSON.parse`；正文不单开读取 RPC——图片经既有 attachment / image-cache 通道可得，文本随所属 turn 窗口读（`cursor` 翻页）可得（design.md 显式不做表）；超阈值行与 `message_end` 弱匹配命中时另带 `key`。`entry` 的形态按「entry 类型登记」表：`custom_message` 行是 `{ type, customType, content, display, details, id, parentId, timestamp }`，没有 `message` 字段；`custom` 行是 `{ type, customType, data, id, parentId, timestamp }` |
| 新增 | `session.snapshot` | 载荷 = `session.history` reply。runtime 检测到路径变更（断链 / 异步段 leafId 与文件尾不同链，此时快照按 leafId 回溯的活跃路径重新装配、窗口在 `parentId` 链上现算）、文件改写、配对失败时主动推送；消费方按规则 1 接受并整体替换，与在途 reply 的到达次序无关（规则 1 的 n 比较保证两次序终态相同） |
| 退役 | `message.bind`、`message.epoch` | 身份不再需要绑定；路径变化由 `pathVersion` 承载，不存在独立翻转记录 |
| 退役（对话投影职责） | `message.modelSwitch`、`message.compactionSummary`、`message.customStart`、`message.bashResult` 及 pi 自身 `entry_appended` 事件的 chat 记录职责 | 这些行统一由确认的 entry 经 `applyEntry` 承载，与重放同一路径。D2 已核产点与消费点（接口簇 V-32；前提簇 FL-24）：`bashResult` 与 `customStart` 已走 `applyEntryFrame`，退役只是去掉中间步；`modelSwitch` / `compactionSummary` 有独立 effect，退役前须确认 `model_change` / `compaction` entry 经 `applyEntry` 产出同一 Message（见 packages/core/src/domain/chat/apply-entry.ts:762-766 有 case），逐帧对照归 filelog-retire 枝起点（INF-09）；其它域（plan 等）的失效信号职责不变 |

### Client → Runtime 的出站约束

- 所有 runtime → 前端消息带 `sessionId`（AGENTS.md 关键规则 7）；`emit` 单 payload 对象（规则 1）。
- 确认帧按文件序号幂等接纳（每序号至多一条），不承诺全局升序：同拍内弱配对的 `message.message_end` 可晚于其后 `message.entry_appended` 出站，消费方按 ordinal 幂等接纳 + 窗口内低序号回填（design 规则 2）。提示帧不承诺与确认帧的先后（同一拍内确认帧的出站决策不晚于提示帧，ADR-0205 ② 的 `flushBefore` 顺序沿用）。
- 对话事实帧不占总线 seq、不进 ring；总线 seq 只属于状态主题、生命周期帧、提示帧与 `client.ack` 簿记。提示帧的 `seq` 仅供出站合并与 ack，core 对话规则不读。

## 工具

不适用：本交付物不新增模型可调用工具。

## 配置

| 键 | 缺省值 | 生效方式 | 说明 |
|---|---|---|---|
| `TAIJI_CHAT_LOG_ANCHOR_TURNS` | 退役 | — | 无锚窗口：快照窗口由 `session.history` 现有 `limitTurns` / `maxBytes` 决定 |
| 尾读字节阈值（建议新增常量 `TAIL_READ_INLINE_MAX_BYTES`） | `256 KB`（256 × 1024 字节） | 代码常量，不设环境变量 | 单行超过阈值 → 确认帧省略 `entry`、不进 `JSON.parse`，只带 `{ordinal, entryId, type}`，正文经索引按需读。定档依据（前提簇 §1.3）：三个真实会话里最小的不误伤不含图行的 2 的幂阈值——不含图行实测最大 233 KB（compaction），128 / 192 KB 会误伤 compaction / custom / system 行。约定落在代码里（AGENTS.md「约定优先落在代码里」） |
| 未配对行缓冲上限（代码常量 `UNMATCHED_LINE_LIMIT`） | `256` 行 | 代码常量 | 超限即视为配对失败：warn + 清空未配对行缓冲 + 推送整体快照 |
| 快照 fileChanges 段字节预算（代码常量 `CHAT_LOG_SNAPSHOT_FILE_CHANGES_BUDGET_BYTES`） | 出站告警档 `8 MB`（复用 `OUTBOUND_FRAME_WARN_BYTES`，与 notice 段 `CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES` 同档） | 代码常量，落点 `packages/runtime/src/services/session/chat-log-budgets.ts`（消费方全在 runtime session 域；`packages/shared/src/constants.ts` 是本任务根禁改文件，常量不落 shared） | 快照 reply 的 `fileChanges` 段按逐条累计字节裁剪，单条即超预算整条省略、绝不静默截断正文（对齐 notices 段形态，[prune A2-4]）；被裁记录保留在尾读器内存，确认前沿之外的后续快照仍可送达；`session.logDump` 导出原始内存状态，不经此裁剪 |
| segments sidecar 写入上界（代码常量 `SEGMENTS_WRITE_ENTRY_MAX_BYTES` / `SEGMENTS_SIDECAR_MAX_ENTRIES` / `SEGMENTS_SIDECAR_MAX_BYTES`） | 单条 `64 KB` / 累计 `512` 条 / 累计 `4 MB` | 代码常量，落点同上（`chat-log-budgets.ts`） | `session.writeSegments` 写入口上界：单条超限显式拒绝（throw → 错误 reply `write_segments_failed`，不截断不静默丢弃，[prune B6-3]）；累计条数 / 字节触顶时新条目按 **drop-oldest 淘汰**写入——从最旧条目起淘汰到新条目可写入，warn 一次（含淘汰原因与条数），reply 带原因字段 `{ evicted, reason: 'sidecar-cap-drop-oldest' }`（[prune RV-10]；badge 语义影响：被淘汰条目对应的最旧结构化段不再随快照重放，重载后该部分退化为纯文本）；core 客户端 API `writeSegments` 透传该回执（[prune RV2-12]：`evicted > 0` 时渲染端升级为可见诊断——每会话首次淘汰弹一次警告 toast + 结构化 warn 留痕，淘汰不再只落 runtime 日志）；同 clientUuid / deferEntryId 覆盖是去重重发，不触发淘汰；快照装配读侧 sidecar 解析体积因此有界，并按 mtime+size 缓存（同一文件版本只读一次） |
| 重同步诊断记录 | 恒开 | 代码内固定 | 每个重同步入口一条 runtime 日志（含 runtime 主动推快照的出口统一落一行，字段同请求入口 [prune C7-4]）：callsite、sessionId、watermark、pathVersion、leafEntryId、确认数、在途数、提示数；不记正文与图片；无开关。`reason` 值域沿用现行（`switch-back` / `switch-in` / `reconnect` / `runtime-restart` / `load-more` / `revoke` / `unspecified`） |
| 尾读耗时采样 | 恒开（debug 级） | 代码内固定 | 每拍 stat + read 耗时与读字节数；F-N1 的判读源 |
| `TAIJI_LOG_LEVEL`（既有） | dev `debug` / prod `info` | 既有 | 本任务不改 tee 内容形态 |

环境变量无新增；`TAIJI_CHAT_LOG_DELTA_MODE` 已按 design.md 未决点 U9 退役（legacy / both 删除后无通道可选，`message.delta_batch` 是唯一形态）。

## 存储

### pi 会话文件：新增字段 = 无

- runtime 对会话文件零写点（C-data-12 边界沿用，F-S1 静态扫描）。唯一写方 = pi 进程（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:812 `appendFileSync`，亲核）。
- `message.taijiMsgId` / `message.taijiEntryId` 的写入侧退役（`identity-bind.ts` 删除）。开发数据目录中存量字段读侧忽略、不清理（design.md 未决点 U8）。
- user 消息重载后的 key 来源按 design.md 未决点 U1 裁决（宿主 2026-12-01 采纳）：恢复 dev-0.13.8 的 `taiji.client-msg-id` custom entry 写入（相对批准基线零新增），完整形态见 design.md「U1 写入恢复的配套」。runtime 对会话文件仍零写点——该 custom entry 由 host-internals 扩展经 `pi.appendEntry` 写入； packages/core/probes/chat-log/static-scan.mjs:259 / `:300` 两项断言改为「仅允许这一条 custom entry 写入」。
- 文件被第三方改写时的行为见 design.md §6「文件改写识别」。

### runtime 进程内存状态（不落盘）

- 位置：尾读器 `packages/runtime/src/services/session/tail-reader.ts`（行解析 `tail-reader-file.ts` / 扫描分类 `tail-reader-scan.ts` / 配对 `tail-reader-frame.ts` / 快照装配 `tail-reader-snapshot.ts`）+ `InflightTracker` 的迁移落点 `packages/runtime/src/services/session/event-interpreter-inflight-tracker.ts`（原定义在 session-log 目录内，filelog-retire 已迁出至本挂点）。delta 模式配置已随 U9 整体删除（无 legacy / both / batch 开关，`message.delta_batch` 是唯一形态），不存在迁移落点。
- 形态：per-session `{ cursor: number, tailOrdinal: number, logIdentity: string, tailEntryId: string, pathVersion: { instance, n }, pendingConfirm: { key, role, digest, frame }[], unmatchedLines: ConfirmedEntry[], alias: Map<entryId, key>, inflight, notices: NoticeRecord[], fileChanges: FileChangeRecord[], recentLines, fileSnapshotCache, fileIndex }`。以上全部是内存读状态，不落盘；会话事实的唯一持久化落点 = pi 会话文件（机检：`scripts/check-chat-log-completeness.mjs`「会话事实唯一持久化落点」段断言 runtime 任务根内零事实正文的第二持久化写点）。
- 有界读缓冲（读状态，非日志副本；上界与生命周期）：
  - `recentLines`：每会话至多 64 行（代码常量 `RECENT_LINE_LIMIT = 64`）的滚动窗口，保留最近解析的文件行（含 `entry` 解析正文），供晚到 `message_end` 的配对收口（晚到超过 64 行即滚出窗口、不再配对）。行上界 = `TAIL_READ_INLINE_MAX_BYTES`（256 KB，超阈值行不进 `JSON.parse`、只存 `{ordinal, entryId, type}` 登记字段），单会话字节上界约 16 MB。生命周期：尾读状态建立时初始化全量扫入，此后随会话在 runtime 生命周期内常驻（确认与否不回收）；文件身份重启（游标重置）时清空重扫，尾读状态销毁（会话 dispose）随之释放。
  - `fileSnapshotCache`：单槽缓存，值 = 最近一次装配的文件派生窗口 `messages`（快照 `messages` 段），键 = 文件路径 / 游标 / 尾序号 / 路径版本 / 别名与 `clientUuid` 版本 / 待确认签名 / 在途开启签名 / segments 元数据 mtime / 查询参数（`limitTurns` / `maxBytes` / `leafEntryId` / `includeOversizeBodies`）的组合键，任一成分变化即失效重算；文件快照读失败时保留上一良好值供「读失败」处置，不写入新值。仅内存，随会话常驻、尾读状态销毁时释放。
  - `unmatchedLines`：未配对行缓冲，至多 `UNMATCHED_LINE_LIMIT` = 256 行，超限 = warn + 清空缓冲 + 推送整体快照。
- `fileIndex`（读状态，非日志副本）：文件行派生的只读索引（`packages/runtime/src/services/session/tail-reader-file-index.ts`），三张 id 级 Map——`ordinalByEntryId`（entry id → 物理行号）、`parentByEntryId`（entry id → parent id）、`clientUuidByEntryId`（entry id → U1 clientUuid）；只存 id 与序号、不存正文，规模 O(文件行数)，万行会话约数 MB。生命周期：尾读状态建立时随扫描结果初始化，文件身份重启（游标重置）时清空重扫，尾读状态销毁（会话 dispose）随之释放。
- 原子性：单线程事件循环内，每拍的「翻译 → 尾读 → 配对 → 转发」在同一同步段；快照装配两段式——同步段（尾读 → 文件尾为叶 → 选窗 → 附四段 → reply）无 await，leafId 核对的 `get_entries{since}` 在其后的异步段。
- 损坏 / 漂移行为：畸形行 → warn + 游标停在该行之前（下一拍重试，无定时器）；同一坏行连续 `MALFORMED_SKIP_STRIKES`（= 2，代码常量）拍未恢复 → 有界跳过（游标越过坏行序号位，该序号不产确认帧）+ warn + 推送 `session.snapshot`，防止持久坏行把尾读永久卡死；文件改写 → 游标重置 + `pathVersion.n` 递增 + 推送快照；配对失败 → warn + 推送快照；异步段 `get_entries` 返回 `Entry not found` → 退回最后一个 pi 已确认 entry id 重试一次（见 packages/runtime/src/services/session/trace-sync.ts:164-166 判定先例），再失败或 RPC 失败 → 不做 leafId 核对 + warn，下一次快照再试。不做任何自动修复或轮询对账（ADR-0122 ⑦）。
- 持久化：pi 会话文件是唯一持久化。runtime 重启后游标从文件长度重新得到，无种子步骤。

### 消费方状态（core，per-session，随分区销毁）

`{ persistent: Map<ordinal, Message>, pending: Map<key, Message>, inflight, notices, W, pathVersion, prefixPages: ordinal[] }`。唯一写方 = 六条派生规则（design.md §4）；开发模式对「持久层每序号至多一条」断言。

### 既有存储不变项

- `history-index/turns.json` sidecar（TurnIndexStore）：不变；尾读器自带同步切行扫描（`tail-reader-file.ts`），不复用 TurnIndexStore 的入口与行解析（其入口 `ensureFresh` 是 async 且带 sidecar 落盘，尾读要求同步、无落盘；前提簇 FL-12）。
- message-bus ring：只承载非对话 stream 主题与生命周期帧。
- 提示记录 / 变更集记录：追加写，随 runtime 生命周期（重启后消失 = 现状一次性语义）。回收只在两条件同时成立时发生（[prune A2-4/RV-2][RV2-5/RV2-6][PRUNE6-1-GUARD] 两条件版）：① 已文件确认（`afterOrdinal` ≥ 0 且 ≤ 确认前沿——记录挂载的文件区间已被确认帧覆盖；`afterOrdinal` < 0 = 发布时尾读器尚未读到任何文件行，记录只经 live 帧一次投递、没有任何快照会再携带它，回收即让切回/重连快照永久丢行（破对账表「同 runtime 生命周期可得」与验收 case F-T1/F-R3），故未锚定记录不回收、随 runtime 生命周期常驻——实务上只有会话首拍前的提示（首 prompt 的 notice）落此形态，内存有界不受影响）× ② ordinal 已低于「core 同路径快照保留前缀的下界」——core 在同 pathVersion 上把窗口下界之前的全部已交付消息保留为前缀（提示行不得早于锚点消息消失），故回收界对齐 core 实际保留窗口（= 本 pathVersion 已交付快照的最小 `windowStartOrdinal`，`pathVersion` 变更随 core 前缀清空一起重置），不再用 runtime 默认窗口下界；旧三条件版的「已被至少一张快照携带」与登记同调用先后执行、评估点恒真（死条件，已删）。② 只在无显式窗口参数 / 无导航覆盖 / 无断链的默认装配上评估（这些状态的出口不代表默认重连快照的真值）；确认前沿推进本身不回收，锚点消息在 core 视图里的记录在同一 pathVersion 生命周期内持续携带（对账表「同 runtime 生命周期可得」与验收 case F-R3）。快照 reply 的 notices / fileChanges 段各有字节预算裁剪（被裁记录保留在内存，见「配置」节两行常量）。

## 对话流可显示内容对账表

枚举基线 = 原运行 `../chat-log/api.md` 第 102～133 行（32 个数据行；D2 接口簇 V-17 已对账：该区间无表头、无分隔行，`awk` 计数 32，派发口径「31 行」与基线第 256 行「31 行」为误计，全文口径统一 32）。每行从原四选一归类改归到新载体，载体五选一：**持久层**（确认的 entry 经 `applyEntry`）/ **在途段**（runtime 最后一值 + 提示帧）/ **提示记录**（runtime append-only 记录）/ **状态主题**（last-value，经 stateSnapshot）/ **UI 本地态**（显式登记，不进协议）。机检 = scripts/check-chat-log-completeness.mjs --display-surface（F-R2）；新增显示内容先在此登记再写代码。「来源」列的行号 D2 三簇均未覆盖，归 filelog-retire 枝 F-R2 机检落地时核对。

| 内容 | 来源 | 新载体 | 快照与重同步后是否可得 | 覆盖 case |
|---|---|---|---|---|
| user 气泡（文本 / skill·file·mention 段 / subagent 去向徽标） | `packages/ui/src/features/chat/UserBubble.vue`；segments 回填 `packages/runtime/src/infra/pi/entry-tree-builder.ts` | 持久层（确认的 user entry；`Message.id` = 别名 ?? `taiji.client-msg-id` 映射值（自带 `u-` 前缀，不再加前缀；现状 `buildClientUuidMap` 只回填 `content`，key 赋值是新增写点）?? entryId）；发送瞬间的乐观气泡 = UI 本地态，key 与确认同 | 可得 | F-T1, F-C4 |
| user 附件图片缩略图 | `packages/ui/src/features/chat/ImageThumb.vue`；落盘 `packages/runtime/src/services/session/attachment-store.ts` | 持久层 + 文件副作用（`attachments/` 目录） | 可得（路径随 entry；文件不进日志） | F-R1 |
| assistant 正文（markdown / mermaid / html-preview 内联） | `packages/ui/src/features/chat/TextRow.vue`、`MarkdownRenderer.vue` | 持久层（确认的 assistant entry）；流式期 = 在途层 + `delta_batch` 提示；快照在途段带全量体 | 可得 | F-T1, F-C1 |
| 思考行（折叠卡 / 进度 chip / 时长） | `packages/ui/src/features/chat/ThinkingRow.vue` | 持久层（entry 的 thinking 块）+ 在途层；进度 = 提示 `progress`；正文按需 `body.subscribe` | 可得 | F-P4 |
| 工具块（名称 / 参数 / 状态 / 输出 / 运行中输出流） | `packages/ui/src/features/chat/ToolRow.vue` | 持久层（assistant entry 的 toolCalls + toolResult entry 的确认）；运行中输出尾窗 = 在途段 `tools` + `tool_call_update` 提示 | 可得 | F-R1, F-C8 |
| 工具结果图片 | `packages/ui/src/features/chat/ToolResultImages.vue`；落盘 attachment-store | 持久层 + 文件副作用（image-cache）；超阈值行确认无 `entry`，正文经索引读 | 可得 | F-N1, F-R1 |
| 子代理行（subagent 工具调用：slug / 模型 / 运行态） | `packages/ui/src/features/chat/SubagentRow.vue` | 持久层（toolCall 状态）；Agents drawer 另由状态主题 `subagents` 供给（不在对话流内） | 可得 | F-R1 |
| 过程卡（聚合段 / 计数 / 窗口渐隐） | `packages/ui/src/features/chat/process-aggregate/AggregateSummaryRow.vue`、`AggregateTape.vue` | 持久层派生（分区内 assistant 的 thinking / toolCalls） | 可得 | F-T1, F-G1 |
| 轮头元信息（tokens / 思考数 / 工具数 / 耗时 / 工作态 / 折叠通知计数） | `packages/ui/src/features/chat/TurnMeta.vue` | 持久层派生（usage / thinking / toolCalls / endedAt）+ 状态主题 `occupancy`（工作态） | 可得 | F-T1, F-R1 |
| 隐藏完成通知折叠行（subagent-bg-notify / workflow-result / managed-session-notify） | `packages/core/src/domain/chat/notify-summary.ts` | 持久层（custom_message entry 确认） | 可得 | F-R1 |
| 子代理定向气泡（subagent-directive） | `packages/ui/src/features/chat/SystemNotice.vue` | 持久层（custom_message subagent-directive 确认） | 可得 | F-R1 |
| scheduler 派发通知行与其他 display:true custom_message | `extensions/universal/scheduler/src/runtime.ts` | 持久层（custom_message 确认） | 可得 | F-R1 |
| bash 执行块（BashOutputBlock）与 background-bash 结构化行 | `packages/ui/src/features/chat/BashOutputBlock.vue`、`SystemNotice.vue` | 持久层（`type:"message"` 且 `message.role:"bashExecution"` 的行确认 / custom_message 确认） | 可得 | F-R3 |
| 「正在执行 bash」活动条与「已 Ns」计时 | `packages/renderer/src/components/panel/message-stream/ActivityStrip.vue` | 在途段（执行态 = `bash_start` 记录无终态）；计时 = UI 本地态时钟 | 可得（执行态随快照在途段） | F-R3 |
| 压缩中 / settling / thinking 活动条与压缩原因文案 | `packages/renderer/src/components/panel/message-stream/ActivityStrip.vue` | 状态主题 `occupancy` + 提示记录 `notice{compacting-reason}` | 可得 | F-R3 |
| 压缩提示行（上下文已压缩 / 摘要） | `packages/ui/src/features/chat/SystemNotice.vue` | 持久层（compaction entry 确认；后台压缩经尾读，原运行零记录缺口消除） | 可得 | F-R1 |
| 分支摘要行（branch summary） | `packages/core/src/domain/chat/effects/registry.ts` | 持久层（branch_summary entry 确认） | 可得 | F-R1 |
| 模型切换行 | `packages/core/src/domain/chat/effects/registry.ts` | 持久层（model_change entry 确认，含 `_recordSelection` 路径——原登记取舍撤销） | 可得 | F-R1 |
| 交接指令行（handoff 提示行） | `packages/core/src/domain/chat/message-turns.ts` | 持久层（user entry 全文派生） | 可得 | F-R1 |
| 变更集卡（ChangeSetCard） | `packages/ui/src/features/chat/Turn.vue` | 提示记录 `file_changes`（key = hostKey）；重启后冷启动静态解析（登记表 #10 双管线差异不变） | 同 runtime 生命周期可得 | F-R3 |
| 停止 / 截断提示行 | `packages/core/src/domain/chat/effects/complete-streaming.ts` | 提示记录 `notice{turn-stopped \| turn-truncated}` + `turn_complete`；投影守卫沿用（无 assistant 产出才放行） | 可得（同 runtime 生命周期） | F-R3 |
| stream_warn 健康警告行 | `packages/core/src/domain/chat/effects/registry.ts` | 提示记录 `notice{stream-warn}` | 可得（同 runtime 生命周期） | F-R3 |
| pi 崩溃恢复横幅（RespawnNoticeBar） | `packages/ui/src/features/chat/RespawnNoticeBar.vue` | 提示记录 `notice{pi-respawn}`；重启后不复活（一次性语义） | 可得（同 runtime 生命周期） | F-T2, F-R3 |
| skill 注入提示行（SkillNoticeInline） | `packages/renderer/src/composables/panel/useSkillNoticeStream.ts` | 提示记录 `notice{skill}`（details 含 clientUuid 锚；无标记 prompt 的内联行由 F-R3 补 DOM 断言） | 可得（同 runtime 生命周期） | F-R3 |
| fork 成功反馈行（ForkNotice） | `packages/renderer/src/composables/effects/useForkNoticeEffect.ts` | 提示记录 `notice{fork}` + UI 本地态（分支状态翻转行） | 成功行可得；状态翻转行不可得（接受，登记） | F-R3 |
| 错误气泡与错误文本 | `packages/core/src/domain/chat/effects/complete-streaming.ts`、`apply-entry-convert.ts`、`packages/runtime/src/services/session/message-dispatcher.ts` | 持久层（assistant entry `stopReason:error`，两侧同一派生函数）；传输层错误 = 提示记录 `notice{stream-error}` + `turn_complete{reason:error}`；`message.error` 帧 = **live-only 错误气泡**（全部 `message.error` 帧，示例 = BeforeSend 否决 / hook 异常 / 投递注册表缺失 / Abort failed / bash 失败 / 压缩失败 / 投递终态失败 / pi 断连未确认 → 当场气泡，直写渲染 ref、fold 重投影即消失、不落记录；登记表 #7 例外⑬） | 持久层与 `notice{stream-error}` 行可得；`message.error` 气泡不可得（live-only，仅本回合重建前可见） | F-C6, F-R3 |
| 自动重试指示（RetryIndicator，Panel / Composer 区，不在对话流内） | `packages/renderer/src/components/panel/Panel.vue`、`Composer.vue` | UI 本地态（`message.auto_retry_start/end` stream 帧；原运行 U12 裁决维持） | 不可得（不在对话流内） | 不适用（UI 本地态） |
| mobile 动作通知行（六类动作通知） | `packages/mobile-renderer/src/shell/app-runtime.ts` `appendActionNotice` | 提示记录 `notice{mobile-action}`（经 `notice.append` RPC） | 可得（同 runtime 生命周期；重开消失 = 现状） | F-R3；人工验收点见 design.md |
| 「已加载最近 N 轮」截断条 | `packages/ui/src/features/chat/TruncatedHistoryBar.vue` | 快照元数据派生（`truncated / loadedTurns / totalTurnsEstimate`） | 可得（随每张快照） | F-C7 |
| 「加载更早」失败行 / 渲染失败占位行 / 跳转按钮 / 朗读·复制·编辑·撤回动作 | `packages/renderer/src/components/panel/message-stream/stream-view-items.ts` | UI 本地态 | 不适用 | 不适用（UI 本地态） |
| turn 展开态 / 思考展开态 / 滚动位置 | `packages/ui/src/features/chat/composables/use-turn-trace.ts` | UI 本地态（key 稳定保证跨快照保持；runtime 重启后 key 退回 entry id 时重置） | 不适用（UI 本地态） | F-I1（key 稳定面） |
| `pending:*` 等 type 'custom' 数据 entry | `extensions/universal/pending-notifications/src/index.ts` | 持久层（确认，reducer no-op 不显示） | 可得（不显示） | F-R1 |

对账结论：原运行归类为「记录（进日志）」的全部内容改归「持久层」或「提示记录」两类——有文件 entry 的走确认，无文件 entry 的走 runtime 提示记录；原运行「model_change（`_recordSelection` 路径）live 不可得」与「compaction 后台压缩零记录」两项登记取舍随尾读消失。UI 本地态仍为六类（重试指示、加载更早失败行与动作钮、展开态与滚动位置、fork 分支状态翻转行、bash 计时时钟、发送瞬间的乐观气泡），逐条列名。

## 挂点

| 挂点 | 位置 | 职责边界 | 降级行为 |
|---|---|---|---|
| 每拍尾读 | `packages/runtime/src/infra/pi/event-adapter.ts` `DISPATCHER` 出口与 `packages/runtime/src/services/session/event-interpreter.ts` 每拍入口（新增调用点；与 `delta_batch` 同拍） | 翻译完该拍全部事件后、转发前调用尾读器；只产出确认与在途更新，不折叠投影 | 读失败 / 半行 → warn + 游标不前进（单一降级出口，下一拍由下一个 pi 事件重试）；畸形行 → warn + 游标停坏行前重试，同一坏行连续 `MALFORMED_SKIP_STRIKES`（2）拍未恢复 → 有界跳过（越过坏行序号位，不产确认帧）+ 推送 `session.snapshot` |
| 确认配对 | 尾读器（建议新增 `packages/runtime/src/services/session/tail-reader.ts`） | 待确认队列 × 新增行配对，谓词按类分两条：四 role 行比对 role + 摘要（按文件行 `.message` 取），`custom_message` 行比对 `customType` + `{customType, content}` 摘要（文件行无 `message` 字段）；维护键别名表；文件领先进未配对缓冲；`message.role:"bashExecution"` 行与超阈值行不参与摘要配对（超阈值行只按 role + 字节数量级与队头弱匹配） | 配对失败 / 缓冲超限 → warn + 推送 `session.snapshot`，不猜；超阈值弱匹配不命中 → 不告警、不推快照 |
| 快照装配 | packages/runtime/src/transport/session-message-handler.ts:885（`handleSessionHistory`）、`handleSessionSubscribe`、推送入口三处共用一个装配函数 | 两段式。同步段（无 await）：尾读 → 活跃路径（文件尾为叶）→ 选窗 → 折叠 → 附四段 → reply。选窗 = 全文件读 `readTailFileEntries` + `selectWindowEntries` 按 `limitTurns` / `maxBytes` 切窗（`tail-reader-snapshot.ts`，文件派生窗口单槽缓存）；`cursor` 前缀翻页段走 HistoryReader 的 `pickWindowRange`（文件直读 + turn 索引，既有路径不变）；导航重建的窗口在 `parentId` 链上现算。异步段（仅活跃 session）：`await get_entries{since: 文件尾 entry id}` 取 leafId 核对 | 文件不存在（首条消息前）→ 空快照 + 在途段，不报错；非活跃 session 不调 pi；异步段失败走单一降级出口（见下两行） |
| 活跃路径核对 | 快照装配异步段 + 尾读断链检测 | leafId 与文件尾同在一条 `parentId` 链上（良性竞争）→ 不动 `pathVersion`；leafId 与文件尾不同链（`entries` 为空而 leafId ≠ 文件尾，或返回条目断链）→ 判导航：`pathVersion.n` 递增、按 leafId 回溯重新装配（窗口在 `parentId` 链上现算，不调用 `pickWindowRange`）、广播 `session.snapshot`，消费方接受时丢弃已加载前缀页；尾读：新行 `parentId` ≠ 尾 entry id（`custom` 行算链环）→ `pathVersion.n` 递增、先推快照再发确认；快照装配回溯活跃路径遇 `parentId` 悬空断链（历史行就地改 id）→ 「active-path chain break」warn + `pathVersion.n` 递增 + 按新 `pathVersion` 重装配，同一断链签名只处置一次；文件链恢复连续（装配无断链）即清签名簿，同一断点再次断裂重新处置（[prune B5-3/RV-6]） | `Entry not found` → 退回处理链登记的最后一个 pi 已确认 entry id 重试一次；不在册时沿文件链向上找 pi 认识的锚（有界 8 跳），pi 叶子落在文件链上 = 文件领先（良性，不判导航）[prune A3-2]；再失败或 RPC 失败（reattach 窗口）→ 不做核对、保持同步段快照 + warn，下一次快照再试；尾行是 header → 不传 `since` |
| 文件改写识别 | 尾读器 + 快照装配 | 长度小于游标 / 首行 entry id ≠ 日志身份 → 游标置 0、全量重读、`pathVersion.n` 递增、推送快照 | — |
| 提示记录发布点 | 沿用现行九个 notice 生产点、`turn_complete`、`file_changes`、`bash_start` / `bash_aborted`、`notice.append` RPC | 帧去 `seq` / `epoch`；`notice` 增 `afterOrdinal`（锚定消息未确认时取当前水位）；append-only | 构造失败 → warn + 丢弃该条（单一降级出口）；`notice.append` 前置不满足 → 拒绝 + 错误 reply |
| transport 出站批与合并 | `packages/runtime/src/transport/session-message-handler.ts` 发送层（现行，不改） | 每 event-loop 拍合批；`flushBefore` 保证确认帧的出站决策不晚于同拍提示帧；按 `client.ack` 滞后合并同块 delta | 队列异常 → 退化为逐帧直发（不丢确认，提示可丢） |
| core 入站 | packages/core/src/coordination/route-inbound.ts:225（`applySeqGap`）、 packages/core/src/coordination/subscription-state.ts:257（`evalSeqGap`）、`:357`（`subscribeSession`） | 对话事实不再有缺口判定（文件只增）；总线 seq 缺口判定只剩非对话 stream 主题职责；`subscribeSession` 携带 `fromOrdinal = W` | — |
| core 投影折叠器 | packages/core/src/domain/chat/store.ts:1427（`applySnapshotTo`）、`:1473`（`applyRecord`）、`:1396`（`applyFileLogRecord`） | 六条派生规则（design.md §4）；`applyRecord` 是帧应用唯一入口（filelog 分区分派 `applyFileLogRecord`：确认进持久层、提示帧进记录层、提示帧白名单放行 legacy effects；非 filelog 分区照 legacy effects 直派发），`applySnapshotTo` 重写快照五规则（整体替换 + 删除锚拼接）；开发模式「持久层每序号至多一条」断言 | 表外转移按 design.md §4 三类处置 |
| 两壳与 btw 入口 | 桌面 `packages/renderer/src/composables/features/sidebar/useSidebar.ts`（`registerAuxiliaryRefresh`）；mobile `packages/mobile-renderer/src/App.vue` connected watch 经 `shell/app-runtime.ts`；btw `packages/renderer/src/stores/btw-replay.ts` | 三条入口只调用 `session.history` + `session.subscribe(fromOrdinal=W)`；适配层对快照 reply 单对象透传（不再逐段转发）；btw 头注改为文件即日志语义 | 失败 → warn，下次时机重试（现状） |
| 重同步诊断记录 | 现行调用点（切入链步 9 / `refreshHistory` / 撤回后刷新 / 回放）→ runtime 日志 | 字段定死：callsite、sessionId、watermark、pathVersion、leafEntryId、确认数、在途数、提示数；不记正文 | 写失败不影响主链 |
| pi 语义登记 | `docs/pi-semantics.json` + 探针（`guard.test` 路径） | 四条语义各配探针；`scripts/check-pi-semantics.mjs` 四包版本一致门禁 | 检查红 = pi 升级未重验，按 C-proc-08 处置 |
| tee 日志 | `packages/runtime/src/infra/logger.ts`（不改） | 不合并 delta、不采样、不丢行 | gzip / IO 失败 best-effort（既有） |
| host-internals | `extensions/taiji/host-internals/src/`（`identity-bind.ts` 删除；`msg-id-mapper.ts` 按 U1 恢复写入） | 不向 pi 消息体写任何字段；`taiji.client-msg-id` 映射写入按 U1 裁决恢复（宿主 2026-12-01 采纳，结构适配而非按行区间回滚，完整形态见 design.md「U1 写入恢复的配套」）；`check-cross-process-literals.mjs` 要求该字面量各侧同串（U1 恢复必经此门，环境簇 E-31） | — |
| 完备性机检 | `scripts/check-chat-log-completeness.mjs` | entry 类型三方对账（pi 落盘类型 ↔ reducer case ↔ 确认路径）+ 对账表逐行映射 | 红 = 未登记 |

## 编号对照

| 编号 | 含义 |
|---|---|
| ADR-0205 / ADR-0206 | 原运行的两条交互层裁决（delta 同拍合并与偏移幂等；ack 事实驱动的合并），本设计原样复用 |
| ADR-0201 | 对话流折叠门改回合级判定；`turnInFlight` 为其唯一输入 |
| U1 / U8 / U9 | design.md「未决点」编号：U1 = user 消息重载 key 来源；U8 = 存量 `taijiMsgId` 字段；U9 = `TAIJI_CHAT_LOG_DELTA_MODE` 的 legacy / both 档（已退役） |
| FL-24 / FL-25 / FL-28 | design.md「方案依赖的论据清单」编号：live 专任帧退役清单、pi `entry_appended` 的职责切分、在途状态模块迁移落点 |
| I-xx / V-xx / INF-xx / E-xx / PR-xx | D2 分册编号：接口核实表行 / 接口簇论据核实行 / 接口簇未核实风险 / 环境簇论据核实行 / 前提簇未核实风险；合并表见 `fact-check.md` §2 / §3 / §5 |
| C-data-12 / C-proc-08 | `docs/constraints.json` 既有约束：runtime 不向 pi JSONL 追加；pi 版本 bump 门禁 |
| 登记表 #10 | `docs/architecture/data-source-registry.md` 第 10 条（变更集 live / reload 双管线） |
| F-T / F-C / F-R / F-S / F-P / F-G / F-K / F-I / F-N | acceptance.md 的 case 编号前缀 |
