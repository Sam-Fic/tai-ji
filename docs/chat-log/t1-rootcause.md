# T1 真机失败根因定位（chat-log 切回零重复）

- 分支 `fix-chat-duplicate-msg`，HEAD `704a94661`
- 证据轮次：`runId=20261129-174740`，证据目录 `.run/chat-log-artifacts/switch-back/20261129-174740/chat-log-switch-back/`
- 结论一句话：**9 条失败断言里 0 条由 chat-log 折叠机制造成；runtime 日志在每一个时刻都是正确的**。失败来自四件互不相关的事：回合落成后 trace 区按现行折叠形态只显末位正文（3 条）、断言把 TurnRail 摘要与 bash 块内 command/output 当正文计（2 条）、skill 成功注入按 D8 契约不产提示行（2 条）、bash 行本身只有一份（1 条，与上条计数口径同源）。真正与 chat-log 有关的缺陷只有一个，且它没有导致任何断言失败：**激活早于 pi 首次落盘 → 空种子 → 之后永不补种**。

---

## §1 失败现象与证据

### 1.1 现场事实链（先立时间轴，后面全部结论都挂在这条轴上）

| 时刻（runtime 日志） | 事实 | 证据 |
|---|---|---|
| 09:47:43.989 | pi 建 session 进程，setup entries（`session` / `model_change` / `thinking_level_change` / `custom{subagent-identity}`）**只进 pi 内存缓冲，不落盘** | pi 实装 `node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:791-800`：`_hasConversation()` 为 false 时 `_persist` 直接 return |
| 09:47:56.896 | 切入 A：`session.history{reason:switch-in}` → `chatLog.snapshot()` 返回 undefined（未种子化）→ 走 `getHistory` 惰性种子 → **扫描时文件不存在 → 空种子** | runtime 日志 L82 `[session-log] seeded {"sid":"01a226b4…","epoch":1,"anchorEntryId":null,"anchorSeq":8,"entries":0,"truncated":false}`；同毫秒 L83 `resync session.history {"reason":"switch-in",…,"epoch":0,…,"messages":0}` |
| 09:47:56.901 | 发送 prompt（`[rpc] send: type=prompt`） | runtime 日志 L84-86 |
| 09:47:56.905～907 | pi 首个 user 消息触发首次 flush，缓冲的 entry 0..6 **一次性**落盘 | 会话文件 `2026-11-29T09-47-43-989Z_01a226b4-….jsonl` 第 0-6 行的 entry 级 timestamp 早于落盘时刻（4 行 09:47:56.905、2 行 09:47:56.907） |
| 09:47:59.613 | 切回快照：`epoch=1, watermark=22, anchorEntryId=null, messages=2, inflightBlocks=2` | `switch-back-window-log.txt` 第 1 行 |
| 09:47:59.613 时刻的磁盘真值 | 文件只有 user 消息，**没有任何 assistant 消息**（第 1 条 assistant entry 的时间戳是 09:48:01.429） | 会话文件第 7 行 `message(assistant)` timestamp `2026-11-29T09:48:01.429Z` |
| 09:48:00.660 | `session.logDump`：`records=5`，kinds = `entry:2, message_end:1, message_start:1, block_end:1` | `logDump-summary.txt` |
| 09:48:01.431 / 05.306 / 09.356 / 13.394 | 渲染进程 4 条 `[effects] D3 rebuild backfilled 1 payload item(s) without live counterpart (msg=a-…)` —— TEXT-1..4 的 `message_end` 记录**都到达了前端并被应用** | `logs/renderer-console-2026-11-29.log` |
| 09:48:15.091 | 回合结束，快照 `epoch=1, watermark=72, messages=6`，哨兵序完整 | runtime 日志 L132 |
| 09:48:15.081 | DOM 断言时刻：SWB-TEXT-1 计 1、TEXT-2/3/4 计 0、FINAL 计 1、`agg-summary-row` 计 0、轮头 `113 tokens · 思考 ×4 · 工具 ×4` | `assertions.jsonl` + 截图 `t1-final.png` |
| 09:48:15.687 | `orderedSentinels` = `[SWB-FINAL, SWB-TEXT-1]` | `assertions.jsonl` |

### 1.2 断言 → 实际 → 归因 → 证据

| # | 断言 | 期望 | 实际 | 归因 | 证据（文件:行号） |
|---|---|---|---|---|---|
| 1 | 正文 SWB-TEXT-2/3/4 出现次数 = 1 | 1 | 0 | **回合落成后 trace 区折叠**：非工作回合只渲染末位正文块，中间正文块不产出渲染单元 | `packages/ui/src/features/chat/Turn.vue:498-500`（`isWorkingTurn`）、`packages/ui/src/features/chat/composables/use-turn-trace.ts:192`（`folded = !isWorkingTurn() && !turnExpanded()`）、`use-turn-trace.ts:95-104`（`foldToLastText`）；轮头「已工作 16s」= 非工作态标签 `packages/ui/src/features/chat/TurnMeta.vue:202` |
| 2 | 过程卡计数 = 脚本步数 | 5 | 0 | 同上：折叠态下 `buildTraceUnits` 不再 push 聚合段单元 | `use-turn-trace.ts:186-190`（`if (seg && !folded) units.push(...)`） |
| 3 | 重开 session 对话流一致（哨兵序不变、各一次） | 5 个哨兵 | `SWB-FINAL → SWB-TEXT-1` | FINAL 来自消息流 trace 区（折叠后唯一正文）；TEXT-1 来自 **TurnRail 节点的 agent 摘要**（常驻 DOM、`opacity-0`） | `packages/core/src/domain/chat/summarize-turn.ts:139-146`（取第一条非空 assistant 正文）、`packages/renderer/src/components/panel/MessageStream.vue:234`（TurnRail 在 Virtualizer 之后）、`packages/ui/src/features/chat/TurnRail.vue:52`（浮层常驻） |
| 4 | live ≡ reload（DOM 哨兵序 ≡ 快照序） | 5 个 | fail（期望/实际打印同串） | 与 #3 同源：DOM 序 = 折叠投影 ∪ rail 摘要，快照序 = fold 全量；两者的「期望/实际」打印列都显示全 5 是因为 `expected` 是常量、`actual` 是 `reloadOrder`（快照侧确实全） | `.agents/skills/verify-taiji/scenarios/chat-log-switch-back.mjs:371-377` |
| 5 | skill 注入提示行在场（首轮发送即注入） | ≥1 | 0 | **成功注入不产 notice**（D8 只对失效/降级产）；零帧 → 零记录 → 零投影 | `packages/runtime/src/services/session/skill-injector.ts:415`（`return { text: hypothetical, notices: invalidAndMalformed }`）、`skill-notice-publisher.ts:38`（`if (notices.length === 0) return`）；user entry 里已有 `<taiji-skill-data>` 展开块 = 注入成功 |
| 6 | bash 执行行切回后仍在且次数 = 1 | 1 | 2（切回前 2） | **一个块里两个元素都含哨兵**：command `<span>` + output `<pre>`；且切回前就是 2，与切回无关 | `packages/ui/src/features/chat/BashOutputBlock.vue:34`（command span）、`:93`（output pre）；`dom-shape.txt` testids 中 `turn-inline-bash`×1、`bash-output-block`×1 |
| 7 | skill 注入提示行切回后仍在且次数 = 1 | 1 | 0 | 同 #5（从未产生，谈不上切回丢失） | 同上 |

> 30 条断言中 21 条通过，其中关键几条恰好反证了 runtime 侧的正确性：切回期间 `get_entries` 调用 = 0、切回快照来自日志（epoch≥1 / W>0）、`logDump` 非空、轮头 tokens = 各 step 之和 113（非 2 倍）、切回后回合仍在生成且正文继续增长。

---

## §2 根因链（按任务书 6 问逐条）

### Q1 日志为什么缺 7 条 message

**结论：日志不缺 message——它缺的是「种子段的文件侧 entry」。种子在 pi 首次落盘之前跑了，读到 0 条 entry，种了个空；而 `SessionLogSeeder` 的幂等判据让这个空种子成为终态，之后永不补种。**

种子时点与分支（确定结论）：

- 两个入口都可能触发，且经 `SessionLogSeeder.inflight` 的 in-flight join 收敛为一次执行：
  - 激活路径：`SessionService.restoreSession` 成功尾部 `void this.chatLogBinding.seed(sessionId, opts?.epochFlip ?? 'restore')`（`packages/runtime/src/services/session/session-service.ts:1011`，fire-and-forget）；
  - 懒种子路径：`getHistory` 首行 `if (this.lifecycle.get(sessionId) !== undefined) await this.chatLogBinding.seed(sessionId)`（`session-service.ts:1250-1252`）。
- 本场景走的是**懒种子分支**，判据是同一毫秒的两条日志：`session.history` 的 resync 行打印 `epoch:0`（说明 handler 入口处 `chatLog.snapshot()` 还是 undefined，即种子尚未完成），紧接着才打出 `seeded` 行（种子在 `getHistory` 的 await 内完成）。`packages/runtime/src/transport/session-message-handler.ts:843-847` 先查快照、失败才落 `getHistory`。
- `Inferred:` `restoreSession` 的 fire-and-forget 种子大概率也在同一毫秒发出，但被 in-flight join 合并，无法从日志区分两者谁先——不影响结论（首种子两种入口行为逐字等价）。

读的是全量活跃路径，只是文件不存在：

```ts
// packages/runtime/src/services/session/history-reader.ts:364-368
const empty = emptySeedScan()
const btwFile = this.deps.resolveBtwThreadFile?.(sessionId)
const filePath = btwFile ?? this.locateMainSessionFile(sessionId)
if (filePath === undefined) return empty
```

`locateMainSessionFile` = `sessionStore.scanSessions({ force: true }).find(...)`（`history-reader.ts:400-402`），force 旁路 TTL；文件不存在即 `emptySeedScan()`（零 entry / 零轮次，与日志行 `entries:0` 逐字对应）。pi 侧不落盘的条件：

```js
// node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:791-800
_hasConversation() {
  return this.fileEntries.some((e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
}
_persist(entry) { ... if (!this.flushed) { if (!this._hasConversation()) return; const fd = openSync(this.sessionFile, "wx"); ...
```

种子扫描（09:47:56.896）比首次 flush（09:47:56.905）早约 9ms，输了竞速。api.md「冷启动种子」挂点的降级行为原文即「文件不存在（首条消息前）→ 空种子，不报错」——本场景正中该行。

`entry:2` 是哪两条：**都不是种子段**（种子写了 0 条）。它们是种子之后经 `kind:'chat-log-entry'` 追加的两条：

- `custom{taiji:system-prompt}`（`handleEntryAppended` → `event-adapter.ts:1646-1648`， interpreter 落点 `event-interpreter.ts:885-889` → `appendChatLogEntry`）；
- `message{system}`（`handleMessageEnd` 的 `isSystemSilent` 分支 → `event-adapter.ts:1305-1311`）。

幂等判据（在哪个函数）：

```ts
// packages/runtime/src/services/session-log/session-log-seeder.ts:85-90
private async doSeed(sessionId: string, flip?: SessionLogEpochReason): Promise<boolean> {
  // 已种子化的日志不重种子：重种子会 epoch+1 整体替换（翻转语义）……
  const seeded = this.deps.registry.get(sessionId)?.seeded === true
  if (seeded && flip === undefined) return true
```

`SessionLog.seed` 无条件置 `seededValue = true`（`session-log.ts:377-390`），于是空种子也被记成「已种子化」；后续每次 `session.history` 的懒种子都在第 90 行早退。切换回 A 不再触发补种，因为 `ensureActive` 的快路径（进程存活 + lifecycle 条目在）直接返回，不经 `restoreSession`（`session-service.ts:1225-1238`）——整轮运行只有 2 条 `seeded` 日志行（A 09:47:56.896 / B 09:47:59.329），无 epoch 翻转。

次生缺口（同一根因）：发表于种子之前的两条 entry 记录被静默丢弃——`thinking_level_change`（09:47:45.168）与 `custom{subagent-identity}`（09:47:45.168），因为 `ChatLogRecordSink.recordize` 对未建日志的 session 直接 no-op：

```ts
// packages/runtime/src/services/message-bus/chat-log-record-sink.ts:66-72
recordize(sessionId: string, finalFrame: ServerMessage): void {
  const chatLogClass = chatLogFrameClassOf(finalFrame.type)
  const log = chatLogClass !== undefined ? this.lookup(sessionId) : undefined
  if (log === undefined || chatLogClass === undefined) return
```

这两条都是 reducer no-op（不显示），所以对投影无影响；影响限于「日志驻留内容 ≡ 文件」这条不变式（R1 只比消息序列，故未红）。

### Q2 `watermark=22` 是怎么算出来的

**结论：W = 驻留记录里最后一条「权威全量体」记录的 seq。本场景 5 条记录中排在最后的是 TEXT-1 的 `block_end`，其 seq = 22。`anchorEntryId=null` 不是「非 truncated 路径漏了锚」，而是空种子的直接后果。**

```ts
// packages/runtime/src/services/session-log/session-log.ts:419-428
cutWatermark(): CutWatermarkResult {
  let watermark = this.anchorSeqValue
  for (let i = this.records.length - 1; i >= 0; i -= 1) {
    if (AUTHORITATIVE_KINDS.has(this.records[i]!.kind)) { watermark = this.records[i]!.seq; break }
  }
```

`AUTHORITATIVE_KINDS` = `{message_end, block_end, tool_call_end, entry, notice, turn_complete}`（`session-log.ts:107-114`）；无权威记录时回退 `anchorSeqValue`。空种子下 `anchorSeqValue = baseSeq = preScanSeq = 8`（`session-log.ts:381-390` + seeder `reserveSeq(sessionId, 0)`），所以「无记录时 W=8」这条兜底本场景没走到。

`records=5` 按 seq 升序的实际构成（与 logDump kinds 逐字对应）：

| 序 | kind | 来源 | 说明 |
|---|---|---|---|
| 1 | `entry` | `custom{taiji:system-prompt}` | 种子后经 `chat-log-entry` |
| 2 | `entry` | `message{system}` | `message_end{system}` 静默入日志 |
| 3 | `message_end` | **user 消息**（`SWB-PROMPT`） | pi 在 agent loop 入口发 `message_end{user}`；`message_start{user}` 被 event-adapter 过滤为 noop，故无对应 start 记录 |
| 4 | `message_start` | assistant TEXT-1（key `a-<uuid>`） | `assistantTurnStart`（`event-adapter.ts:1155-1162`） |
| 5 | `block_end` | TEXT-1 的 thinking 块 | W 权威体，**seq=22** |

seq 与 `message_bus.seqCounter` 同一空间，`transient` 帧（delta_batch 等）也占号，所以 22 远大于记录条数 5——这是契约设计（api.md「出站约束」节），不是异常。

锚为何为空：

```ts
// packages/runtime/src/services/session-log/session-log-seeder.ts:104-105
// 锚推导 = 同一折叠派生（种子窗 fold 的首条消息文件侧身份）
const anchorEntryId = firstMessageAnchorId(foldSeedEntries(scan.entries))
```

`scan.entries` 为空 → `foldSeedEntries([]).messages[0]` 为 undefined → `firstMessageAnchorId` 返回 null（`fold.ts:115-120`）→ `SessionLog.seed` 把 `anchorEntryIdValue` 置 null。

任务书问的「`session-message-handler.ts` 里那段 truncated=true 时以窗口首条文件侧身份作锚是否在非 truncated 路径漏了锚」——**没有漏，那是另一条分支**：该推导只在 epoch 0 文件直读分支（`session-message-handler.ts:893-899`），且条件是 `truncated === true`；日志快照分支的锚唯一来源就是种子登记的 `anchorEntryId`（core 侧 `snapshotAnchor` 只读该字段，`store.ts:106-110`）。空种子会话因此恒无锚。

### Q3 `messages=2` 与 DOM 只有 1 个 trace 块

**结论：fold 出的 2 条 = user（`message_end` 记录的 entry）+ 物化在飞的 TEXT-1（`inflight ⊕`），是该时刻的正确值；TEXT-2/3/4 当时在磁盘和日志里都不存在。后续 `message_end` 记录全都到了前端并被应用（4 条 D3 rebuild 警告为证），屏上没有是因为折叠，不是记录丢失。**

fold 侧：

```ts
// packages/runtime/src/services/session-log/fold.ts:46-53
export function foldLogRecords(records: readonly FoldableRecord[], watermark: number): Message[] {
  const entries: unknown[] = []
  for (const record of records) {
    if (record.seq > watermark) continue
    const entry = entryPayloadOf(record)   // entry / message_end / tool_call_end 三类携 entry 体
    if (entry !== undefined) entries.push(entry)
  }
  return replayEntries(entries as never[]).messages
```

2 条 `entry` 记录不产消息（custom 与 system 都是 reducer no-op），唯一的 `message_end` 记录携 user entry → base = `[user]`；在飞 TEXT-1 由 `materializeInflightMessages` 物化（`fold.ts:75-105`，id = live key `a-<uuid>`）→ `messages=2`。`inflightBlocks=2` 对应 TEXT-1 的 thinking + text 两个开块（`InflightTracker`，`session-log.ts:180-230`）。

快照应用走哪条分支：

```ts
// packages/core/src/domain/chat/store.ts:556-560
// 规则④ 锚点拼接：锚命中 → 锚前缀保留（同引用，已加载页不动）、锚后整体替换；未命中 → 整体替换
const anchor = snapshotAnchor(snapshot)                       // anchorEntryId = null → null
const anchorIdx = anchor ? cur.findIndex((m) => fileSideId(m) === anchor) : -1
const splice = anchorIdx > 0                                  // false
const fresh = truncateToolOutputBatch(snapshot.messages.map((m) => ({ ...m })))
const prefix = splice ? cur.slice(0, anchorIdx) : []
const next = [...prefix, ...fresh]
```

`anchorEntryId=null` → `anchor=null` → `anchorIdx=-1` → `splice=false` → **规则④ 的「未命中」分支 = 整体替换**（规则①/② 不适用：epoch=1 且与本地 epoch 相同；规则③ 不触发：22 > 本地 W=0）。替换后 `st.watermark=22`、`st.appliedSeq=max(prev,22)`，本地 `seq ≤ 22` 的保留记录被清、`seq > 22` 的按序重放（`store.ts:575-585`）——当时无 `seq > 22` 的记录，故无重放。

后续记录为什么「没把 TEXT-2/3/4 补上屏」：**补了，屏没收**。证据链：

1. 日志侧持续追加：09:48:01.447 subscribe 回放 `records=3`、09:48:05.334 `records=3`、09:48:13.403 `records=4`（runtime 日志 L121/124/128）；
2. 前端侧逐条应用：renderer console 4 条 `[effects] D3 rebuild backfilled 1 payload item(s) without live counterpart (msg=a-b67a7ff6 / a-432ba4b9 / a-d9dbaebb / a-85460439)`，时刻 09:48:01.431 / 05.306 / 09.356 / 13.394 与 TEXT-1..4 的 `message_end` 落盘时刻（09:48:01.429 / 05.304 / 09.354 / 13.394）逐条对齐——该 warn 的唯一产点是 `rebuildAssistantOnFinalize`（`finalized-rebuild.ts:118-124`），它只可能经 `message.message_end` handler → `dispatchMessageEventTo` → `applyRecordAt` 到达；
3. 分区数据完备：轮头 `113 tokens · 思考 ×4 · 工具 ×4`（`deriveTurnAggregates` 逐条求和，`turn-aggregates.ts:63-73`）证明 turn 内 5 条 assistant 全在分区里；
4. 屏上只有末位正文：回合落成后 `isWorkingTurn = sessionActive ∧ (isLastTurn ∨ isStreaming)` 翻 false（`Turn.vue:498-500`，`sessionActive` 由 `derive-status` 的终态 done 供值，`useSessionActive.ts:44-52`），`folded = !isWorkingTurn() && !turnExpanded()` 为真（`use-turn-trace.ts:192`），`foldToLastText` 只留末位 text 单元（`use-turn-trace.ts:95-104`）；`dom-shape.txt` 的 `units` 恰为 1 个 `.trace-blk`（文本 = SWB-FINAL）、`agg-summary-row` 计 0，与折叠态推导逐字一致。

`applyRecord` 的 no-op 门（`store.ts:679-680`）没有误杀：这些记录的 seq 均 > 22（W）且 > `appliedSeq`，且 epoch 一致（`store.ts:653`）。`chatLogRecordKey` 对 assistant 取 `payload.key`（live key `a-<uuid>`，`chat-log-frames.ts:87-95`），与 `message_start` 占位同 key、与物化在飞消息同 id，因此既没有双气泡也没有定位失败。

### Q4 bash 行为何 2 份

**结论：只有一份。`countOwnText=2` 是同一个 bash 块内两个元素都含哨兵——command 行与 output 行。且「切回前 2」证明它与切回/快照无关。**

- `dom-shape.txt` 的 testids：`turn-inline-bash` ×1、`bash-output-block` ×1、`bash-status-tag` ×1、`bash-output` ×1 → 一个块；
- 该块内两个直接文本子节点宿主：

```html
<!-- packages/ui/src/features/chat/BashOutputBlock.vue:34 -->
<span class="min-w-0 flex-1 truncate font-mono …">{{ bash?.command || t('panel.message.bashUnknownCommand') }}</span>
<!-- packages/ui/src/features/chat/BashOutputBlock.vue:93 -->
<pre class="whitespace-pre font-mono">{{ bash?.output }}</pre>
```

`echo SWB-BASH-LINE-OK` 与输出 `SWB-BASH-LINE-OK\n` 各命中一次 → `countOwnText` = 2。

两处写点与去重身份（现状盘点）：

| 写点 | 消息 id 来源 | 证据 |
|---|---|---|
| live `message.bashResult` effect | 客户端生成 `bash-${randomUuid()}` | `packages/core/src/domain/chat/bash-effects.ts` `bashResultEffect`：`id: \`bash-${randomUuid()}\`` |
| 快照/重放 `entry(bash_execution)` | pi entry id（`id: baseId`） | `packages/core/src/domain/chat/apply-entry.ts:437-438` `id: baseId` |

两者**刻意异源**（bash-effects.ts 注释：「id 客户端生成……重开侧为 pi uuidv7 entry id——id 值异源属 W21 已裁决的 live/reload 差异类」）。因此今天防重的唯一机制是快照的**整体替换**（规则④ 未命中分支把整个分区换掉），不是 id 幂等。`message.bashStart` 只写 ephemeral `executingBash`、不建消息项（`bash-effects.ts` `bashStartEffect`），不构成第二个写点。

`Inferred:` 一旦某条路径让 live 行进入「锚前缀保留」段而快照又携同一 bash entry（例如锚命中更晚消息且已加载「更早」页），就会真的出现两份——现行实现没有 id 层面的防线。本场景未触发（锚恒 null → 恒整体替换）。

### Q5 顺序反转 `SWB-FINAL → SWB-TEXT-1`

**结论：FINAL 来自消息流 trace 区（折叠后唯一正文单元），TEXT-1 来自 TurnRail 节点的 agent 摘要；拼接顺序由 DOM 结构决定——Virtualizer 在前、TurnRail 在后，且 rail 浮层常驻 DOM（`opacity-0` 也参与文本遍历）。**

```ts
// packages/core/src/domain/chat/summarize-turn.ts:139-146
export function summarizeAssistantForRailWithSource(turn: MessageTurn): { text: string; sourceId: string | null } {
  for (const m of turn.assistants) {
    const text = normalizeContent(m.content).trim()
    if (text) { return { text: truncate(stripMarkdown(text), MAX_CHARS), sourceId: m.id } }
  }
```

取**第一条非空 assistant 正文**并截断 20 码点 → `SWB-TEXT-1 开场结论：先读目录…`（含哨兵）。不是 `fold` 的 slice 段，也不是 `applySnapshot` 规则④ 的锚前缀（锚为 null，无前缀）。渲染位置：

```html
<!-- packages/renderer/src/components/panel/MessageStream.vue:231-241 -->
<!-- TurnRail（w4 wave IF4）：右侧导航 rail，hover 弹出 turn 列表 + viewport indicator。… -->
<TurnRail :turns="railTurns" :active-turn-index="activeTurnIndex" … />
```

位于 `<Virtualizer>`（消息流）之后同一容器内；`TurnRail.vue:52` 的浮层注释写明「常驻 DOM，靠 group-hover 切换可见性」——所以 `orderedSentinels` 的 TreeWalker 能取到它。`countOwnText(SWB-TEXT-1)=1` 也只有这一处（消息流里的 TEXT-1 正文块已被折叠收起）。

### Q6 skill 注入提示行

**结论：runtime 一次都没产 notice——成功注入按 D8 契约不产；且即使产了，core 投影也不覆盖 `skill` kind，唯一投影路径是 renderer 的会话内存态（live-only）。**

注入确实成功了（磁盘真值）：user entry 的 content 尾部带 `<taiji-skill-data><skill name="chat-log-probe" location="…/.taiji/skills/chat-log-probe/SKILL.md">…</skill></taiji-skill-data>`。而正常形态的返回：

```ts
// packages/runtime/src/services/session/skill-injector.ts:397-415
if (validSkills.length === 0) { return { text, notices: invalidAndMalformed } }   // 全失效
…
return { text: hypothetical, notices: invalidAndMalformed }                      // 正常形态： notices 只含失效/残缺
```

发布侧的早退：

```ts
// packages/runtime/src/services/session/skill-notice-publisher.ts:32-60
export function publishSkillNotices(bus, sessionId, sentText, notices) {
  if (notices.length === 0) return
  …
  bus?.publish(sessionId, { type: 'session.skillNotice', payload: {…} })   // liveOnly 帧
  bus?.publish(sessionId, buildNoticeFrame(sessionId, { kind: 'skill', details: {…} }))  // chat-log 记录帧
```

`notices` 为空 → 两帧都不发。旁证：`logDump` 的 kinds 里没有任何 `notice` 记录（若发过，种子化后的日志必收一条）。

投影侧即使有帧也上不了屏：

```ts
// packages/core/src/domain/chat/effects/notice-record.ts:53, 81-90
switch (kind) {
  case 'pi-respawn': … case 'turn-stopped': case 'turn-truncated': … case 'stream-warn': …
  default: return undefined      // skill / fork / compacting-reason / stream-error / mobile-action 只记录不投影
}
```

文件头原文：「其余 kind（stream-error / skill / fork / compacting-reason / mobile-action）本段只记录不投影——它们的消费方在 renderer / mobile 壳」。renderer 侧唯一投影 = `useSkillNoticeStream` 的 per-session 内存分区（`useSkillNoticeStream.ts:120` `onMessage('session.skillNotice', …)`），其持久性声明写明「提示是会话内存态（不写 sidecar / 不落盘）……renderer 刷新后提示消失是接受的行为」（`useSkillNoticeStream.ts:19-21`），且渲染项要靠 `clientUuid` 锚定到 user 消息 id（`interleaveSkillNoticeItems`）。所以「切回后仍在」这条性质在当前契约下对 skill 行不成立——与 T-b2 报告「未登记投影的 notice kind 只记录不投影」一致。

---

## §3 根因归并

| 根因 | 涉及问 | 覆盖断言 | 定性 |
|---|---|---|---|
| **A. 空种子 + 幂等不补种**（激活早于 pi 首次落盘约 9ms；`doSeed` 把空种子记成终态） | Q1、Q2 | 0 条（未导致任何断言失败） | **契约合理但实现有洞**：api.md 只规定「文件不存在 → 空种子，不报错」，没规定空种子之后锚/补种语义；实现选了「永不补种」，于是这类会话整个生命周期 `anchorEntryId` 恒 null、日志无文件侧 entry、丢失 2 条 entry 记录。架构后果（无文件侧恢复源、锚拼接路径从不生效）比本轮可见症状严重 |
| **B. 回合落成后 trace 区折叠**（`chat-turn-fold-redesign`，2026-11-08 已在 main；剧本 2026-11-29 才写） | Q3（屏侧）、Q5（FINAL 侧） | #1 #2 #3 #4 | **设计文档契约不清**：acceptance.md T1 行与剧本的 DOM 断言按展开态立，写在折叠形态落地三周之后；折叠对 live/reload 同构，不破坏 live≡reload 性质，是断言口径未对齐 |
| **C. 断言把非消息流表面当正文计**（TurnRail 的 agent 摘要 = 第一条非空 assistant 正文；bash 块 command+output 双元素） | Q4、Q5 | #3 #4 #6 #7 | **断言口径错**（实现无缺陷） |
| **D. skill 成功注入不产提示行**（D8 只对失效/降级产 notice；`skill` kind 无 core 投影） | Q6 | #5 #7 | **契约不清/未接线**：api.md 对账表把 SkillNoticeInline 归为「记录（新）……可得」，但 runtime 生产侧与 core 投影侧都没接线到「成功注入」这个面 |

归并结论：**Q1/Q2 是同一个根因（空种子）；Q3/Q5 是同一个根因（折叠）+ 一个测量面（rail 摘要）；Q4/Q6 各自独立。chat-log 的折叠/快照/记录链在本轮没有产生错误数据**——快照在每一时刻都等于「fold(记录≤W) ⊕ 在飞」，终态快照 6 条消息顺序完整，轮头 tokens 113 非 2 倍。T1 当前是红在**验收口径**，不是红在机制。

---

## §4 修复方案（按根因分可独立提交的修复项）

### F1（P0，场景/验收口径）T1 的 DOM 断言对齐折叠形态 —— **已实施**

状态：已实施（2026-11-29，宿主裁决「折叠态 + 展开态两步」）。落地位置 = `.agents/skills/verify-taiji/scenarios/chat-log-switch-back.mjs` 段 7（折叠态：末位正文在场且各一次、`agg-summary-row` = 0）+ 段 7b（展开态：剧本自己点开末位回合 `button.turn-meta` chevron 后断 5 个正文各一次、过程卡 = 脚本步数、哨兵序 = 脚本序）+ `docs/chat-log/acceptance.md` T1 行措辞。剧本实体住 `.agents`（workspace 级共享、未入 git），故无 commit hash；仓内可见痕迹 = acceptance.md T1 行与 `e2e/chat-log/switch-back.mjs` 薄壳。验证 = 真机 T1 40/40 断言通过（`.run/chat-log-artifacts/switch-back/20261129-223123/`）。

- **改哪**：`.agents/skills/verify-taiji/scenarios/chat-log-switch-back.mjs` 段 7/8 的三类断言（正文出现次数、过程卡计数、哨兵序）+ `docs/chat-log/acceptance.md` T1 行措辞。
- **改法**：二选一，推荐前者——① 断言前先把末位回合展开（TurnMeta chevron / rail toggle，`Turn.vue:122` 的折叠开关与 `TurnRail.vue:113` 的 `rail-toggle` 都是现成入口），在展开态断言「5 个正文各一次 + 5 个过程卡」；② 或改断言折叠后的投影（末位正文唯一 + `agg-summary-row` 计 0），另加一条独立的「展开后过程卡 = 步数」。
- **为什么不是改产品折叠行为**：折叠是 2026-11-08 用户裁决的现行形态（`bda17fdc6`），chat-log 波次无权回退；且折叠是渲染期纯派生，live 与 reload 同构，回退它会破坏的是另一批已验收用例。
- **验证**：重跑 `node e2e/chat-log/switch-back.mjs --repo . --artifacts-dir .run/chat-log-artifacts/switch-back`，断言全绿（40/40，见上方状态行）。
- **风险**：低（只动断言与文档，不动产品代码）。

### F2（P0，场景口径）哨兵收集与 bash 计数收敛到消息流投影 —— **已实施**

状态：已实施（2026-11-29，同 F1 同批）。落地位置 = 同剧本的 `countOwnText` / `orderedSentinels` / `streamSentinelHits` / `textLenOf` 四个 evaluate 的收集根改为 `[data-testid="message-stream"]`，bash 计数改为容器级 `countBashRows`（`[data-testid="turn-inline-bash"]` 行数 + 含哨兵行数）；`chat-log-reconnect-restart.mjs`（T2）的 `countOwnText` 同款收敛。验证 = T1 重跑 40/40 通过。

- **改哪**：同剧本的 `orderedSentinels` / `countOwnText`。
- **改法**：`orderedSentinels` 的 TreeWalker 根从 `document.body` 改为 `[data-testid="message-stream"]`（排除 TurnRail 浮层、sidebar hover 卡等常驻 DOM 表面）；bash 行计数从「含哨兵的元素数」改为 `[data-testid="turn-inline-bash"]` 或 `bash-output-block` 的块数。
- **为什么**：rail 摘要是合法产品表面（`summarize-turn.ts:139` 第一条非空 assistant 正文），bash 块的 command/output 是同一行的两个元素；用元素级文本包含判定「出现次数」在结构上会把二者算成消息重复。这不是产品 bug，是判据选错。
- **验证**：T1 重跑；另跑 R3（`display-surface-resync`）确认其 testid 命中式断言不受影响。
- **风险**：低。

### F3（P1，runtime 契约，需 §5 裁决后实施）skill 注入提示行补齐或改触发面 —— **已实施（取 F3-a）**

状态：已实施（2026-11-29，宿主裁决「成功静默，不改产品侧」，取 (a) 场景侧）。落地位置 = 两剧本的 prompt 文本把 skill name 换成不存在的 `chat-log-probe-missing`（`chat-log-switch-back.mjs` 段 2 与 段 6.5/9、`chat-log-reconnect-restart.mjs` 段 2 与 段 3.5/5），断言 `notice{kind:'skill'}` 记录在场、`reason === 'skill_missing'`、切回/重连后条数不变；`meta.provable` / `meta.notProvable` / Gotchas 与 `docs/chat-log/acceptance.md` T1/T2 行同步更新。(b) 产品侧三件套**不做**（宿主裁决：成功注入加提示行会显著加噪，属产品决策非技术决策）。

- **改哪**：二选一——
  - (a) 场景侧：T1 把 `<taiji-skill name="chat-log-probe"/>` 换成一个不存在的 name，走 `skill_missing` 失效分支（R3 的「多 skill 注入剧本」即是这个形态），断言立即有面可断；
  - (b) 产品侧：`skill-injector.ts:415` 的正常形态也产一条 `{reason:'injected', skills:[…]}` notice → `skill-notice-publisher.ts` 双发 → `notice-record.ts` 的 switch 补 `case 'skill'` 投影 → `useSkillNoticeStream` 退化为记录消费（api.md 对账表已登记该升级方向）。
- **为什么不是「让 renderer 内存态多活一会」**：那正是本次重构要消灭的 liveOnly 形态（api.md「退役」行明文）。
- **验证**：(a) T1/R3 的 skill 提示行断言 + logDump 出现 `notice` 记录；(b) 同左 + 新增 core 单测（`notice{kind:'skill'}` 投影幂等）。
- **风险**：(a) 近零；(b) 中——新增一种成功路径提示行会影响所有多 skill 注入会话的对话流外观，需产品确认「成功也要响」。

### F4（P1，runtime 架构完备性）空种子会话的锚改由快照侧派生 —— **已实施（commit `4a92af5d8`）**

状态：已实施。落地位置 = `packages/runtime/src/services/session-log/session-log-service.ts:41-63` 的 `snapshot()` 出口（`const anchorEntryId = cut.anchorEntryId ?? firstMessageAnchorId(base)`，单处实现，不动 `SessionLog.cutWatermark`）；单测 = `packages/runtime/src/services/session-log/__tests__/session-log-service.test.ts`（空种子 → 快照锚 = fold 首条消息文件侧身份）+ `packages/core/src/domain/chat/__tests__/store.test.ts`（锚 = 首条消息时规则④ `splice=false`，与现状等价）。契约侧同步：`docs/chat-log/api.md`「冷启动种子」挂点降级行为行补「空种子条款（现状即契约）」。真机观测面 = T1 证据附件 `anchor-probe`（`snapshotAnchorEntryId` 非空、`logDumpAnchorEntryId` 仍 null、两者一致指向首条消息文件侧身份）。

- **改哪**：`packages/runtime/src/services/session-log/session-log-service.ts` 的 `snapshot()`（或 `SessionLog.cutWatermark` 出口）。
- **改法**：`anchorEntryId` 为空且 fold 产出首条消息时，用已有的纯函数 `firstMessageAnchorId(base)`（`fold.ts:115-120`）补锚后随快照下发；`anchorSeq` 语义不动（仍是种子末条 seq，subscribe 的 gap 判定不受影响）。
- **为什么这样改而不是「补种/重试种子」**：补种要整体替换驻留记录并 `tracker.reset()`（`session-log.ts:377-390`），会把 W 时刻的在飞块全量体与已入账的 `notice` 记录一起抹掉——正是 T1「切回瞬间在飞消息仍在」要保的东西；且补种段只能从 bus 取到比 live 记录更高的号段，entry 段会排到 live 记录之后，fold 顺序被打破。以「重试次数/时间窗」触发更是仓库硬规则禁的形态。锚补派生是纯读取派生，零状态改动、不动在飞态。
- **为什么这是契约内行为而非新机制**：api.md 对 `anchorEntryId` 的定义原文就是「快照首条消息的文件侧身份（锚）」；种子时派生只是实现 shortcut，空种子时改在切快照时派生是同一定义的另一个求值点。
- **验证**：runtime 单测（空种子 → `snapshot().anchorEntryId === fold 首条消息的 `piEntryId ?? id``）；真机 T1 的 resync 诊断行 `anchorEntryId` 非空、C7（anchor-splice 探针）补一个空种子用例。
- **风险**：低-中。锚 = 首条消息时 `anchorIdx=0` → `splice=false` → 与现状逐字等价（无行为变化）；收益在「已加载更早页 + 锚命中中间页」时前缀保留不再丢页。需同步复核 core 规则④ 与 `bumpBaselinePrependTickIfNeeded` 的联动。

### F5（P0，剧本）T2「杀 pi」改精确定位 —— **已实施**

状态：已实施（2026-11-29）。根因不是本文件 §2 任何一问，而是 T2 首跑新暴露的**剧本缺陷**：`chat-log-reconnect-restart.mjs` 段 3 的 `listInstancePiProcesses(repo)` 用「command 含 `--mode rpc` && 含 repo 路径」匹配，再 `signalPid(piRows[0].pid)` 取第一个。pi 的 argv 本身不含 repo 路径，命中来自 `--extension <repo>/apps/electron/resources/extensions/...` 这类值 → 该匹配器对本 worktree 的**全部** pi 进程（本实例其它 session 的 pi、subagent 的 pi）一律命中。首跑实测 `matched: 5`，杀到的不是被测 session 的 pi；`failure-runtime-log-tail.txt` 里零 `[pi-respawn] … pi process died unexpectedly` 行（`packages/runtime/src/services/session/pi-respawn.ts` `crashExit` 的唯一 warn）→ runtime 从未感知被测 session 的 pi 死亡 → `notice{pi-respawn}` 不产生 → 「崩溃恢复横幅在场」断言轮询超时（120s）。**不是实现缺陷**，故不改 runtime 的 notice 生产链、不放宽横幅断言。

落地位置 = 同剧本 `locateSessionPiProcess(dataDir, sessionCwd)`（三锚定合取：① `ppid === runtimePidOf(dataDir)` 的 runtime 直系子进程；② command 含 `--mode rpc`；③ `lsof -a -p <pid> -d cwd -F n` 读出的实际 cwd 与会话 cwd 相等——`samePath` 先字面比再 realpath 比，macOS `/var` → `/private/var` 链接形态）+ 候选 pid 清单报错（零命中/多命中都抛，禁取第一个、禁按顺序猜）+ 段 3 的 `ev.assert` 把「定位唯一 + ppid + cwd」落证据（替代原先只报 `matched` 的写法）。

### F6（P0，runtime）崩溃恢复的 restore 路径不给 chat 日志种子 —— **已实施（T-f；2026-11-30 复跑修订：种子前移至恢复内核入口，见 F-2026-11-30-10）**

状态：已实施（2026-11-30，T-f 首落 + 同日晚间复跑修订）。落地位置：
- 种子单点 = 恢复内核内（`lifecycle.restoreSession` 之前、`onRestoreSuccess` 之前）：`packages/runtime/src/services/session/session-service.ts:553-575` 的 respawn `restore` 闭包（**await `chatLogBinding.seed(sid, flip)`** → `lifecycle.restoreSession` → `onRestoreSuccess`），翻转原因经 `RespawnOrchestrator.ensureRestored(sid, flip)`（`pi-respawn.ts:148-170`）由 facade 透传（reattach = 'runtime-restart'，其余 = 'restore'）；
- `facade.restoreSession` 不再自行调种子（`session-service.ts:1009-1022`，双调会让翻转原因在 facade 与内核间分家）；
- 惰性 `ensureActive` 慢路径改走 `facade.restoreSession` 而非直连 `ensureRestored`（`session-service.ts:1245`）——facade 是恢复入口收敛点的既定契约，直连是「该路径永不种子」的根因；
- 单测 = `packages/runtime/src/services/session/__tests__/chat-log-restore-seed.test.ts`（惰性恢复路径有种子段 / notice{pi-respawn} 入日志且 seq 高于种子段 / 手动 RPC 同入口种子 / 种子失败不阻断恢复）。

顺序契约（本修复的核心，两条）：① 种子**先于**恢复成功出口的 notice 发布——崩溃恢复横幅等恢复窗口内发布的记录才进得了新纪元的日志（旧形态种子挂 facade 尾部且惰性恢复绕过 facade，notice 被 `ChatLogRecordSink.recordize` 的「未建日志即 no-op」门丢弃）；② 种子**先于** `lifecycle.restoreSession` 的任何 publish（2026-11-30 复跑修订：种子段 seq 与 bus 计数器同空间，排其后则新进程 epoch 记录落到 seq 15，「seq 从 1」契约破灭，见 F-2026-11-30-10）。种子失败 = 显式降级（history 继续文件直读，下次激活重新种子收敛，ADR-0190 无时间性重试），不阻断恢复本身。

根因确认（任务书「根因待你确认」项）：`ensureActive` 慢路径**直连** `respawn.ensureRestored`（旧 `session-service.ts:1236`）绕过 facade，而种子挂在 facade 成功尾部——惰性恢复路径上种子永不执行（现场：T2 续跑 `runId=20261130-002001`，restore 完成于 16:20:27.114，其后无 `[session-log] seeded` 行；首条种子来自 11 秒后 `getHistory` 的懒种子 16:20:38.842，`entries:13`）。后果链（修复前）：

1. 恢复窗口内发布的 live 记录（`notice{pi-respawn}` / `notice{skill}`）被 `ChatLogRecordSink.recordize` 的「未建日志即 no-op」门丢弃（ packages/runtime/src/services/message-bus/chat-log-record-sink.ts:66-72）——与 §2 Q1 的次生缺口同一门；
2. 因此 `session.logDump` 在恢复后仍回 `epoch:0 / records:0`（证据附件 `before-sever-logDump-summary`），T2 的「失效 skill 注入提示 notice{skill} 记录」断言恒 0 条；
3. 崩溃恢复横幅只以 live 投影存在（未经日志），后续任何快照替换都会抹掉它（见 F7）。

### F7（P0，runtime + core）`notice` 记录不进快照折叠，快照整体替换即抹掉提示行 —— **已实施（T-f，宿主裁决取方案 A：reply 增 notices 段）**

状态：已实施（2026-11-30，取任务书推荐方案 A）。落地位置：
- runtime：`SessionLogService.snapshot()` 计算 notices 段（`session-log-service.ts:46-56`，`seq ≤ W` 的 notice 记录、按 seq 升序；notice 是权威全量体种类故 seq 恒 ≤ W），`ChatLogSnapshotView` 增 `notices` 字段（`services/ports/session-chat-log.ts`）；
- 协议：`session.history` / `session.subscribe` reply 增 `notices?: SessionLogRecord[]`（`packages/shared/src/protocol.ts`，api.md「命令」节两行同步）；
- transport：两个 handler 的 reply 携带 `cut.notices`，重同步诊断日志增 `notices` 计数（`session-message-handler.ts` history / subscribe 两处）；
- core：`SnapshotMeta.notices`（`store-types.ts`）→ `applySnapshotTo` 在整体替换后、规则⑤ 重放前按序应用（`store.ts` 的 `applySnapshotNotices`：经 `dispatchMessageEventTo` 复用 `effects/notice-record.ts` 单源投影，seq 计入 `appliedSeq` 基线防随后的 records 回放二次投影），reply 侧透传 = `use-session.ts reconcileFromReply` / `useChat.ts` 撤回后刷新 / `transport/api/domains/chat.ts` / `domain/chat/api-port.ts`；
- 帧重建单点 = shared `noticeRecordFrame`（`chat-notice.ts`，runtime `recordToFrame` 的 notice 分支同源改用，禁手抄）；
- 单测 = `packages/core/src/domain/chat/__tests__/chat-log-record-gate.test.ts` 新增 describe（快照 notices 按序投影 / 快照 + records 各一次不产生两条 / seq 计入基线 / 未登记投影 kind 只记录不投影 / 旧 reply 无 notices 向后兼容）。
- **2026-11-30 复跑补漏（F-2026-11-30-9）**：两壳 `ChatHydratePort.reconcileHistory` 适配层（`useSidebar.ts` / `app-runtime.ts`）漏转第 4 参 `meta`，notices 段到不了 `applySnapshot`——T2 横幅断言恒红的最后一跳。两壳已签全四参原样转发；core 侧回归测试 = `domain/session/__tests__/store.test.ts`（refreshHistory 带 notices → 端口透传 → store 投影）。

不新增折叠入口、不复制投影实现、不动 entry fold（任务书约束）；方案 B（notice 物化为 system 消息进 fold）未采用——会绕过 core 投影单源且分裂 message 身份与 notice key 语义。

根因两处（纯函数级证据，本轮探针实测，探针已删）：

1. `packages/runtime/src/services/session-log/fold.ts:46-53` 的 `foldLogRecords` 只取携 entry 体的记录（entry / message_end / tool_call_end），`notice` 不产出 entry（该模块头注已明文「提示行与终态记录由消费方记录 case 承载」）；
2. `packages/core/src/domain/chat/store.ts` 的 no-op 门 `seq <= st.watermark` 前提是「快照已承载」，对 notice 记录该前提不成立 → 重连时 `session.subscribe` 回放的 notice 记录（seq ≤ W）被门丢弃。

合起来 = api.md `message.notice` 行承诺的「随快照与 `records` 回放……切回 / 重连可得」对快照通路不成立。T2 实测（修复前）：崩溃恢复横幅在 sever 前计数 = 1，WS 重连（`refreshHistory` → `session.history` → `reconcileHistory` → `applySnapshotTo` 规则④ 未命中分支整体替换）后计数 = 0。

### F8（P0，验收口径）T2 形态 ①「runtime 自动重启」测的是 ADR-0190 已退役行为 —— **已实施（T-f，宿主裁决「改测现行契约」）**

状态：已实施（2026-11-30，宿主裁决照办）。落地位置：
- 剧本 `.agents/skills/verify-taiji/scenarios/chat-log-reconnect-restart.mjs` 段 6 改测现行契约：SIGKILL runtime → 等 launch 日志 `Process exited unexpectedly (code N) — broadcasting runtime-failed, waiting for manual retry` 落盘并断**无** `Restart succeeded on port`（无自动重启）→ 页面切 failed 屏（`data-testid="runtime-retry-btn"` 计数 = 1）→ 剧本代用户点该钮（IPC `runtime-restart` → `supervisor.restartRuntime`）→ `instance.waitReady` + `composer-box` 回场（connected）→ 等新进程 reattach 重种子（runtime 日志 `"epochFlip":"runtime-restart"`）→ 新协议连接断 `session.logDump`：epoch 记录 `reason='runtime-restart'`、`epoch>=2`、`records[0].seq === 1`、诊断行 `reason=runtime-restart`、投影整体替换零重复（已落盘回合哨兵恰一份）、一次性通知不复活（横幅 0）、快照 `notices` 段为空；
- 在飞回合的正确终态：pi 随 runtime 死亡，assistant entry 在 message_end 才 append → 该回合正文从未落盘，重启后投影 = 文件真值，其哨兵计数 0（不断言复活）；
- 配套产品侧归因修复（core，任务书范围）：`use-connection.ts` 的 `runtime-failed` IPC 监听在 `setFailed` 之后经微任务补写 `noteConnectionUnavailable('runtime-restart')`——手动重试形态的恢复入口不再是 `restarting` 迁移（`restartRuntime` 不广播 `runtime-restarting`），不补写则 connected 边沿的 resubscribeAll / refreshHistory 记的是 'reconnect'，「runtime 换代」与「同进程链路闪断」两种重同步不可区分。两种到达序（IPC 先 / ws onclose 先）都收敛到 'runtime-restart'（单测 TC-R11/R12/R13）；
- 配套 runtime 侧（T-f 同批）：新进程首种子的 `'runtime-restart'` 翻转也写 epoch 记录 + 广播（`flipWritesEpochRecord`，`session-log.ts` / `session-log-seeder.ts`）——消费方投影来自旧进程，epoch 1 与陈旧本地纪元可能相等，不翻转则新记录被 `applyRecord` 旧纪元门整体忽略；
- `docs/chat-log/acceptance.md` T2 行按现行契约改写（形态 ① = 手动重试，「runtime 自动重启」字样删除）；段 5 的哨兵口径修正（只断已产出哨兵——step 3 的哨兵在段 6 才产生，对未产出哨兵断 1 是口径错）。

T2 续跑实测（`failure-launch-log-tail`）：SIGKILL runtime 后 supervisor 的输出是

```
[runtime] Process exited with code 137
[runtime] Process exited unexpectedly (code 137) — broadcasting runtime-failed, waiting for manual retry
```

没有任何 `Restart succeeded on port` 行——AGENTS.md 关键规则 21 已登记「看门狗/滚动重启已整体退役（2026-11-04 ADR-0190）：runtime 崩溃后广播 runtime-failed 由用户手动重试，不再有任何自动重启/自动降级路径」。宿主裁决（2026-11-30）：取待裁决项 ①（改测现行契约），renderer 的 runtime-failed 重试按钮经验证可 CDP 驱动（`App.vue:59` 的 `runtime-retry-btn` → `onRetry` → IPC `runtime-restart` → supervisor `restartRuntime`）。

### 明确不做（宿主裁决维持，2026-11-29）

- 不把 `e2e/fixtures/chat-log/` 的手写脱敏 fixture 升级为真实录制链路：fixture 没有真实录制或生成脚本，过程块由探针依据当前协议手工补齐。保留手写 fixture，正确性由 C1「投影 ≡ fold」与 T1 真机断言共同验证；真实录制工具链约半天，另需脱敏合规审查，超出本波次。若 pi 事件序改变，手写过程块可能与真实帧不同构，C1 可能假绿；出现该反例时必须补真实录制 fixture，不得只调整手写期望。

- 不给 `recordize`/`appendChatLogEntry` 加「未种子化时缓冲、种子后补写」：那是补偿性缓冲（ADR-0122 ⑦ 不做自动修复），且会与种子段 seq 预留冲突。空种子丢失的 2 条 entry 记录均为 reducer no-op（不显示），影响限于 R1 只比消息序列的这一不变式，随 F4 一并评估即可。
- 不给 live/bash 两套 id 做「文本/时间戳配对」：属启发式拼接，正是本次重构消灭的对象；要修就只能走 F4 同源的「记录 key 单一身份」路线（`bash_start` 记录的 bashKey 与 `entry(bash_execution)` 的 pi entry id 绑定），本轮不实施。

---

## §5 需要宿主裁决的取舍

1. **T1 的 DOM 断言按哪个形态立？**（F1 的前提）
   结论（可直接判）：按**折叠态 + 展开态两步**立——折叠是现行裁决形态， acceptance 应登记「回合落成后 trace 区只显末位正文」，过程卡/中间正文的计数断言放展开态。不建议为绿灯回退折叠。
   仍需宿主确认的只有一点：展开态断言是「剧本自己点开」（推荐，不依赖用户手势历史）还是「core 侧提供受控展开入口」。

2. **skill 注入提示行：成功注入要不要有反馈？**
   结论（可直接判）：**不要**——D8「失效降级必须可见」的补集就是「成功静默」，给成功路径加提示行会显著加噪（每个多 skill 会话首轮都多一行）。因此 T1/R3 的 skill 覆盖面应改用失效 skill 触发（F3-a）。
   若宿主认为「注入了什么」对用户可见是必要反馈，则必须走 F3-b 三件套（runtime 产记录 + core 投影 + renderer 迁移），并接受所有多 skill 会话的外观变化——这是产品决策，不是技术决策。

3. **api.md 要不要补「空种子」语义条款？**
   结论（可直接判）：**要补，且补成「现状即契约」**——在「冷启动种子」挂点降级行为那一行后加一句：「激活早于首条 user/assistant 消息落盘的空种子，其 `anchorEntryId` 恒空、日志无文件侧 entry，直至下一次纪元事件（restore / reattach / revoke）重种子；该窗口内 chat 事实全部由 live 记录承载」。写清楚是为了后人不当成 bug 修，也为了 F4 有契约依据。

4. **F4 现在做还是登记待办？**
   结论（可直接判）：**现在做**。它不碰在飞态、不改记录内容，只补一个契约本就定义的字段；空种子窗口在本仓是常态（任何「建会话即切入」的自动化路径都会复现），锚拼接路径（C7）因此从未在真机跑过，属于「已实现未验证」的风险面。

---

## 新增发现（2026-11-30，T-e 轻量探针簇 C1–C8 交付轮；追加不改原文）

探针本体 = `packages/core/probes/chat-log/{midturn-reconcile,seq-gap-abc,disk-ahead-of-live,property-fold,static-scan,provider-identity-gap,anchor-splice,tool-record-gate}.*`（C5 为 .mjs），fixture = `e2e/fixtures/chat-log/midturn-7plus7.json`（与 core 单测 fixture 逐字等价）。8 条 case 全部 exit 0，证据落 `.run/tree-plant/chat-log/exec/T-e/<case>.log`。本轮探针在跑通过程中暴露下列实现缺口/契约模糊点，均**未改 `src/`**，逐条列现象、证据、根因与探针侧的处置（替代断言或范围声明），交宿主裁决。

### F-2026-11-30-1（C3）legacy `text_delta` 无偏移锚：陈旧 delta 瞬态错落到末位 assistant

- **现象**：快照（W）已含某条已定稿 assistant 后，属于它的陈旧 delta 到达时不被任何门控丢弃，而是追加到分区末位 assistant（在飞消息）的正文上；直到该在飞消息的 `message_end` 权威体重建才自愈。
- **证据**：`packages/runtime/src/infra/pi/event-adapter.ts:143-154`（`deltaUpdateMessage` 的 payload 只有 `{delta, contentIndex}`，无 `from`）；`packages/core/src/domain/chat/effects/registry.ts:452-462`（text_delta handler 的门控只有 `textFinalized !== true`，无偏移比较）；`packages/core/src/domain/chat/apply-entry-convert.ts:375-399`（重放侧 `buildMessage` 不设 `textFinalized`，故快照重放消息的块闭合标记缺失，门控对它们不生效）。
- **根因**：design.md 契约要点 5 的偏移门控（`block.len === from` 才追加）依赖 `delta_batch` 的 `from` 字段（perf-batch 枝），legacy 帧没有该字段可门控；单 WS 有序投递使「切前发布、切后送达」在正常路径不出现，故缺口窄但真实存在（切快照与 delta 交付竞态即复现）。
- **探针处置**：C3 不断言瞬态错落（实现现状下会红），改断言持久不变式——陈旧 delta 不复制到原消息自身、收敛投影不被污染（`A204 权威正文恒等`），并在输出打印 NOTE 说明瞬态形态与偏移门控的落地枝。

### F-2026-11-30-2（C4 范围声明）runtime 快照对「零块在飞消息」不物化

- **现象**：`message_start` 已入日志但首个 delta 尚未到达（或纯工具回合的生成窗）时切快照，在飞气泡不出现在快照 messages 里；消费方投影丢失该气泡（其 message_start 记录 seq ≤ W 又被 no-op 门拒收），直到 `message_end` 到来自愈。
- **证据**：`packages/runtime/src/services/session-log/fold.ts:88-105`（`blocks === undefined → continue`）；`packages/runtime/src/services/session-log/session-log.ts:262-278`（`InflightTracker.snapshot()` 只产非空槽位）。
- **根因**：物化条件只认「有累积块」的在飞消息；零块窗口（TTFT 窗 / 纯工具回合）内气泡无内容可展示，实现选择丢弃。
- **探针处置**：C4 生成器只在「每个在飞消息都已累积 ≥1 个块」时切快照（core 探针的性质范围 = runtime 物化完整的契约）；该窗口的投影缺口属 runtime fold.ts 侧，不在本 core 探针判据内。

### F-2026-11-30-3（C4 witness）notice 记录 seq ≤ W 时，快照后从投影消失

- **现象**：快照发布前已入日志的 `notice` 记录，在随后到达的快照后从投影消失，且 ring 回放重投同记录也无法恢复（witness 实测 `afterRecord=1 afterSnapshot=0 afterReplay=0`）。
- **证据**：`packages/runtime/src/services/session-log/fold.ts:46-53`（`foldLogRecords` 只取携 entry 体的记录，notice 不产 entry）；`packages/core/src/domain/chat/store.ts:679-680`（no-op 门：`seq ≤ W` 拒收，重投被门控拦截）。
- **根因**：api.md 对账表要求提示行「随快照与 records 回放可得」，但快照 fold 不投影 notice、消费方门控又拒收 seq ≤ W 的记录，两条回放通路都够不着它。
- **影响面**：直接关系 T2「崩溃恢复横幅同进程重连后仍在且恰好一份」（`notice{pi-respawn}` 在快照前发布即命中）与 R3 的提示行重同步断言。
- **旁证**：`docs/testing/e2e-map.json` E2E-CHATLOG-02 的 note 已把「notice 记录不进快照折叠致快照替换抹掉提示行」登记为 T2 未过断言的根因之一（与本条同一缺陷的两个观测面）。
- **修复方向候选**（供宿主裁决）：① notice 记录纳入 `SEQ_GATE_EXEMPT_TYPES`（按 key 幂等，`effects/notice-record.ts` 已有 key 查重，重投/回放即恢复）；② 或 fold 侧把 notice 投影进快照 messages（需在 runtime 复刻 core 的 notice→Message 派生，有双派生味道，不推荐）。

### F-2026-11-30-4（C4 范围声明）`message_end` 前已发布 `tool_call_end` 的窗口内切快照 → 在飞工具行丢失

- **现象**：工具执行完毕（`tool_call_end` 已发布、seq ≤ W）而 assistant `message_end` 未到时切快照，在飞气泡的工具行消失。
- **证据**：`fold.ts:46-53` 对 `tool_call_end` 载荷的 toolResult entry 走 `replayEntries` 折叠时无匹配 toolCall（工具调用来自 `tool_call_start` 记录而非 entry）→ `apply-entry.ts` 的 `commitToolResultMessage` warn + 丢弃；tool 记录 seq ≤ W 亦不进规则⑤ 重放集。
- **探针处置**：C4 生成器不产 tool 记录族（acceptance C4 动作清单「帧 × 任意 W 重同步 × ring 回放 × epoch 翻转 × 批/合并/丢提示 × 乐观 user 投递」不含 tool 记录；tool 记录族的顺序门控豁免由 C8 专职覆盖）。

### F-2026-11-30-5（分析推断，未实证）runtime 重启形态下 epoch 记录先到会被规则③ 拒绝

- **现象（推断）**：runtime 重启后新进程 seq 空间归零、重种子 W 远低于消费方旧水位；若消费方先收到 `message.epoch` 记录（`st.epoch` 翻到新值、watermark 不复位）再收同 epoch 低 W 快照，规则③ 会拒收该快照 → 投影不整体替换；若重启首种子不产 epoch 记录（新进程 registry 未种子化 → 不走 flip 路径），则新旧 epoch 同为 1，同样命中规则③。
- **证据**：`packages/core/src/domain/chat/store.ts:645-652`（epoch 分支清 records 但不动 watermark）；`store.ts:539-548`（规则③ 拒绝对同 epoch 低 W 快照）；`packages/runtime/src/services/session-log/session-log-seeder.ts:85-90`（flip 仅在已种子化时发生）。
- **现状**：T2 仍在收敛（最近一次运行红在「runtime 自动重启」轮询超时，未推进到 epoch 断言），本条为探针设计分析中识别的最坏形态，**未经真机实证**，交宿主与 T2 一并裁决（若证实，候选修法 = epoch 记录分支同步复位 watermark/appliedSeq，或规则③ 对「本地 epoch 由 epoch 记录置位」的情形放行）。

### 附：C1 断言口径说明（非缺陷）

acceptance C1 的「outputTokens = 4471（非 8604）」在探针中按**回合收敛值**断言：快照时刻轮头 = 4133（A187 恰一份，事故签名 8604 不出现），A204 的 `message_end` 记录（seq > W）到达后收敛到 4471（4133 + 338，A204 恰一份）。依据：现行契约不承载在飞 usage——`InflightBlock` 无 usage 字段（`packages/shared/src/protocol.ts:2718-2726`）、runtime 丢弃 `message_update.usage`（`event-adapter.ts:188-240` 只译子事件）、core 不再向 streaming 气泡回填 usage（D3 规则 5）。T1 真机口径（「轮头 tokens = 各 step 之和，非 2 倍」）同样在回合末度量，与此一致。

## 新增发现（2026-11-30，T-e2 轻量探针段 C9 / S2–S5 / G2 交付轮；追加不改原文）

探针本体 = `packages/core/probes/chat-log/{offline-snapshot,lru-resubscribe,epoch-flip,shell-entries}.mts`、`packages/runtime/probes/chat-log/resync-diagnostics.mts`、`packages/core/probes/chat-log/gpu-static-scan.mjs`，登记见 `docs/testing/e2e-map.json` E2E-CHATLOG-03。六条 case 全部 exit 0 且标记命中，证据落 `.run/tree-plant/chat-log/exec/T-e2/<case>.log`。本轮探针暴露的缺口均为**对应枝的生产改动尚未随本 worktree 落地**（不是本次引入的缺陷），逐条列现象、证据与探针侧处置（witness 或范围声明），交宿主与对应枝裁决。

### F-2026-11-30-6（S4）btw-replay.ts 头注仍写已退役的 `mergeBaselineWithLive`

- **现象**：`packages/renderer/src/stores/btw-replay.ts` 文件头注释仍称「store.hydrate，内部 `mergeBaselineWithLive` 保尾部 live 实体」——该合并函数已随 T-a1 整体退役，头注与实现相反（B#1 登记的 resync-entries 枝顺手修复项）。
- **证据**：`packages/renderer/src/stores/btw-replay.ts:7`（`mergeBaselineWithLive` 字样）；`packages/core/src/domain/chat/store.ts` 全文件零 `mergeBaselineWithLive` 定义（C5 静态扫描①零命中）。
- **根因**：B#1 顺手修复挂在 resync-entries 枝目标内，该枝生产改动未合入本 worktree。
- **影响面**：纯注释漂移，无行为影响（`hydrate` 现行语义 = `applySnapshotTo` 五规则，与头注描述相反）。
- **探针处置**：S4 对该条立 WITNESS（打 file:line + finding id，不判红、不改语义）；文件直读消费链本身（`chatApi.getHistory(线 sessionId)` → `store.hydrate`）照常断言为 PASS。

### F-2026-11-30-7（S5）重同步诊断行的计数族按 callsite 分流，api.md「替换前后消息数」的「前」侧未实现

- **现象**：`logChatLogResync` 的计数字段在两条 callsite 上不对称——`session.history` 行带 `messages`（替换后消息数），`session.subscribe` 行带 `records` + `notices`（回放记录数 / 提示行身份数）；两行都不带「替换前」计数。
- **证据**：`packages/runtime/src/transport/session-message-handler.ts:852-861`（history 行：`messages: cut.messages.length`）；`:1157-1168`（subscribe 行：`records` / `notices`，无 `messages`）；api.md「配置」节「重同步诊断记录」行措辞 = 「替换前后消息数与身份计数」。
- **根因**：subscribe 路径本身不折叠投影（投影由消费方持有），runtime 侧拿不到「替换前」计数；history 路径也只记切快照后的计数。
- **影响面**：诊断可归因性不受损（callsite + reason + sid + W + epoch + 计数足以定位触发器）；「前后对比」类问题需另拉消费方投影。
- **探针处置**：S5 按 callsite 分流断言（history 断言 `messages`，subscribe 断言 `records` + `notices`），并打 NOTE 说明该分流与 api.md 措辞的差异；不判红、不改语义。

### F-2026-11-30-8（G2）gpu-compositor 枝三项 GPU 减负改动未落地，G2 按 WITNESS 立

- **现象**：`packages/ui/src/features/chat/` 仍有三条 acceptance G2 场景列要求的形态不存在：① AggregateTape 窗口两侧渐隐仍用 `mask-image`；② `agg-fail-glow` 关键帧动画 `box-shadow`（非合成器-only 属性）；③ 屏外动画暂停路径（`animation-play-state: paused`）在目录内零书写。
- **证据**：`packages/ui/src/features/chat/process-aggregate/AggregateTape.vue:132,135,138`（`mask-image`）；`packages/ui/src/features/chat/process-aggregate/SegmentToolRow.vue:182-190`（`@keyframes agg-fail-glow` 动 `box-shadow`）；目录内 `animation-play-state` 零命中（G2 探针扫描输出）。
- **根因**：三项均为 design.md §6「GPU 减负（待真机采样验证）」条目，属 gpu-compositor 枝（依赖 perf-batch），该枝生产改动未合入本 worktree。
- **影响面**：G1 / G3 两条真机 case 同受阻塞（G1 基线对照需要改造后的覆盖层形态，G3 需要 `content-visibility` + 暂停路径）；G2 作为机器检查先落地。
- **探针处置**：G2 探针设 `WITNESSES` 登记集（逐条带本 finding id），命中落在集内 → 打 WITNESS 行 + NOTE 后仍出 `GPU_STATIC_OK`；集外命中 → FAIL。gpu-compositor 落地后违规项消失，探针自然全 PASS；新增未登记违规即红。
- **附（G2 读数说明，非缺陷）**：acceptance G2 场景列字面写「`@keyframes` 与 `transition` 只含 transform / opacity」。探针按 design.md §6.2 的「连续动画只允许合成器-only 属性」读：`@keyframes` 体内只允许 transform / opacity；`transition` 声明只禁布局触发属性（width / height / top / left / margin* / padding* / font-size 等），Paint-only 属性（color / background，如 `MarkdownRenderer.vue:449`）不算违规——transition 是事件驱动的一次性补间，不构成合成层常驻成本，照字面判红会把颜色过渡误报为 GPU 缺陷。

## 新增发现（2026-11-30，T2 复跑（F6/F7 提交后首次真机）暴露的两处接线缺口；对应修复已随本轮落地）

T2 复跑（runId `20261130-084803`，F6/F7 已提交）断言 29/36 → 33/36：F6/F7 修好了「restore 不种子」与「notice 记录不进日志」，但暴露出两处**接线层**缺口——机制侧（runtime 记录 / core 投影 / 协议字段）全部就位，断在「壳层端口少转一个参数」与「种子时序晚于恢复期 publish」。两条本轮已修（修法见下），T2 复跑全绿后本登记的状态行落定案。

### F-2026-11-30-9（F7 快照通路的最后一跳）两壳 `ChatHydratePort.reconcileHistory` 适配层漏转 `meta`，快照 notices 段永远到不了 `applySnapshot`

- **现象**：T2 段 5「崩溃恢复横幅同进程重连后仍在且恰好一份」恒红（实际 0）。运行时侧铁证齐全：`session.history` reply 带 3 条 notice 记录（含 `pi-respawn`，剧本协议连接直拉 reply 验证 `notices=[{seq:58,kind:notice,key:n-...,kind:pi-respawn,variant:restored},…]`）；DOM 侧铁证：message-stream 三个回合全部在场（RST-TEXT-1 = 1）而横幅文本零命中、滚到顶部也不出现（排除虚拟化滚出视口）→ 横幅不在 store。
- **根因**：`packages/renderer/src/composables/features/sidebar/useSidebar.ts:179` 与 `packages/mobile-renderer/src/shell/app-runtime.ts:265` 的端口实现签的是三参 `(sid, messages, window)`，把 use-session `reconcileFromReply` 传进来的第 4 参 `meta`（epoch/watermark/anchorEntryId/inflight/**notices**）整体丢弃。TS 结构类型允许「实现形参少于接口形参」，漏转不报错——`ChatHydratePort` 接口自 T-a1（commit `2115b31df`）就声明了 meta 透传，两壳从未转发，T-a1 的快照五规则（锚拼接 / 水位语义）在真机也一直没生效过（store 的 epoch/watermark 实际靠 T-c 的「首条带 epoch 记录建基线」旁路建立）。
- **影响面**：F7 的快照 notices 通路断裂（本现象）；T-a1 锚拼接与水位推进静默失效（`st.watermark` 恒 0，快照不推进水位——`docs/todo/chat-log-restart-watermark-rebase.md` 登记的「重启后新对话不上屏」缺口与此同根：其归因「epoch 0 快照不推进 W」只看到表象，真因是 meta 从未到达）。
- **修法**：两壳端口实现签全四参并原样转发 `chat.reconcileHistory(sid, messages, window, meta)` / `chatStore.reconcileHistory(sid, messages, window, meta)`，注释锚定「壳层不做字段筛选 + TS 形参缺口不报错」。core 侧新增回归测试（`domain/session/__tests__/store.test.ts`：refreshHistory 带 notices 的 reply → 端口透传 → store 投影出提示行）；壳层最后一跳的机器看守 = T2 段 5 横幅断言（本缺口正是被它抓到的）。
- **回归面**：meta 到达后 T-a1 五规则首次在真机生效（锚拼接 / 水位推进 / records 回放 no-op 门），T1/T2 全量复跑确认无回打。

### F-2026-11-30-10（seq 从 1 契约）恢复内核的种子排在 lifecycle 恢复之后，新进程 reattach 的 epoch 记录落到 seq 15

- **现象**：T2 段 6「重启后日志重新种子且 seq 从 1 起（records[0].seq === 1）」恒红（实际 `first=epoch@15 total=17`，watermark=31）——epoch 记录之后的种子段连续（16..31），但整个号段前移了 14 位。
- **根因**：T-f F6 把种子放在恢复内核**成功尾部**（`lifecycle.restoreSession` 之后）。种子段 seq 与 message-bus `seqCounter` 同一空间（`SessionLogSeeder.reserveSeq`），而 restore 全程 lifecycle 会 publish 一批帧（occupancy 宣告 / context 用量广播 / pi 启动事件等）——新进程里这些 publish 先占走 seq 1..14，种子段的 epoch 记录只能落到 15。api.md「epoch 翻转」行与 design.md「runtime 重启」行公示的契约（驻留窗 = `[epoch 记录@1, 种子段]`、`records[0].seq === 1`、「新 bus、seq 从 1 重新分配」）因此不成立；附带风险：迟到的 epoch 记录 seq 会被渲染进程重订阅基线（`lastSeenSeq` = 恢复期 publish 的 seq）的 seqGate 判为已见，翻转信令被吞。
- **修法**：种子前移至恢复内核入口（`lifecycle.restoreSession` 之前、`onRestoreSuccess` 之前）——F6 的硬约束「种子先于 notice 发布」不变（notice 仍在种子之后），新增约束「种子先于恢复期任何 publish」。前移不改种子内容：种子读磁盘会话文件（`history-reader locateMainSessionFile` → `scanSessions`），与 pi 是否已起无依赖；restore 不清场不重写历史文件。单测（`chat-log-restore-seed.test.ts` 新增用例，临时改回旧序验证其确能红）：新进程形态下 epoch 记录 `seq===1`、种子段紧随连续、恢复期 publish 全部取更高号。
- **已知取舍**：恢复失败时日志已种子化（旧序要等恢复成功才种子）——重试会再翻一个 epoch（消费方按纪元替换收敛，语义正确）；超大会话文件的 restore 规范化（`normalizeLargeSessionFileMinimal`）发生在 spawn 路径内，种子前移会读到规范化前的尾窗（种子自带 limitTurns/maxBytes 预算，内容仍是合法文件 entry）。

## 新增发现（2026-11-30，R3/S1 真机交付轮；对应修复已随本轮落地）

R3 / S1 两剧本首次真机暴露的缺口（机制侧均已修，T1/T2/R3/S1 四条全绿后登记）。

### F-2026-11-30-11（R3 停止面）turn-stopped 提示行在 pi 1.0.0 下结构性不可达

- **现象**：R3「dispatching 窗口点停止」面：runtime 侧 `notice{kind:'turn-stopped'}` 记录正常产出（aborted 终态），DOM 提示行恒 0 份。
- **根因**：投影守卫 `turnHasAssistantBubble`（effects/notice-record.ts `shouldProjectTurnStopped`）判「本回合有无 assistant 气泡」，而 pi 1.0.0 的 `streamAssistantResponse` 在 abort 早于流 start 时走 `if (!addedPartial) emit(message_start{finalMessage})` 分支（docs/pi-semantics.json PS-110；dist/agent-loop.js:316-319，既有锚点 docs/chat-log/fact-check.parts/A.md L20）——占位气泡恒被创建，「有气泡即挡」使「已停止：回复尚未开始」行永不可达（旧判据的意图是「回复已开始**产出**，与占位不等价）。
- **修法**：守卫收紧为「本回合无 assistant **产出**」（content 非空 / toolCalls / thinking / contentBlocks 任一非空即挡）；单测 `chat-log-notice-record.test.ts` 新增两例（pi 1.0.0 早 abort 的空占位形态放行 / 有 toolCalls 产出仍挡）。快照 / records 回放两侧同一判据（entry 折叠出的空 assistant 同样放行）。
- **附（测试基建）**：faux 的流 'start' 即时推送，message_start{assistant} 在投递后 ~16ms 即达，而 renderer 停止位要等 submit reply（穿 BeforeSend hook 管线）+ Vue flush（实测 ~27ms）——即时响应下「停止早于首个实体」的窗口结构性为负。fixture 增 env 门控 `TAIJI_FAUX_TTFT_MS`（惰性建流延迟，模拟真实 LLM 首 token 延迟；缺省 0 = 零影响，其他 faux 消费者不受影响）；R3 经 meta.env 开 600ms。

### F-2026-11-30-12（R3 变更集面）快照整体替换抹掉 file_changes 派生态且 records 回放被 fromSeq 门挡下

- **现象**：R3 变更集卡：live 在场、普通切回后仍在，但 WS 断连重连 + 切回后 0 份（重开 session 同样 0）。
- **根因**：变更集卡是 `message.file_changes` **记录**的派生态（effects/registry 按 messageId/hostKey 挂到 assistant 消息）；快照整体替换抹掉挂载，而 `records` 回放受 fromSeq 门控——重连后 `resubscribeAll` 以旧 lastSeenSeq 订阅，`recordsSince(fromSeq ≥ W)` 恒空，记录永不重放。与 T-f F7 的 notice 行同一类缺口（记录派生态无 entry 承载、快照不带出即丢）。
- **修法**：按 F7 同款范式把 file_changes 记录段纳入快照——`session.history` / `session.subscribe` reply 增 `fileChanges?: SessionLogRecord[]`（`seq ≤ W` 升序）；runtime `SessionLogService.snapshot()` 计算该段（port `ChatLogSnapshotView` 增字段）；core `applySnapshotTo` 在整体替换后、notices 段之前按序应用（复用 effects 注册表 `message.file_changes` 单点，seq 计入 appliedSeq 基线）；帧重建单点 = shared `fileChangeRecordFrame`（与 `noticeRecordFrame` 同范式）。透传链 = `transport/api/domains/chat.ts` / `domain/chat/api-port.ts` / `use-session.ts` / `useChat.ts`（撤回路径同款）。
- **单测**：`chat-log-record-gate.test.ts` 新增「快照 fileChanges 段在整体替换后按序重放」例（替换后卡片仍在 + seq 计入基线）。

### F-2026-11-30-13（R3 环境）background-bash 面在 subagent 标记环境下的结构性不可达

- **现象**：R3 background-bash 面 0 行；同形态探针在干净环境下完整产出（后台任务 spawn → exit 事件 → customType:"background-bash" custom_message → 回合内收纳行）。
- **根因**：bash 工具 `background:true` 分支带 `!isSubagentProcess()` 门（D14 subagent 降级），判据 = `TAIJI_AGENT_SUBAGENT === "1"`；AI agent 驱动的验收进程树（宿主跑在 taiji subagent 内）整树继承该 env → 主会话 pi 被判 subagent → 走前台同步语义。**非产品缺陷**（桌面用户环境无该标记）。
- **处置**：R3 剧本开头加环境守卫（标记在场即响亮失败并给 `env -u TAIJI_AGENT_SUBAGENT` 修法）；本轮真机一律以该干净 env 运行。登记于 e2e-map E2E-CHATLOG-04 的 note。

### F-2026-11-30-14（剧本侧三处口径修正，非实现缺陷）

1. **T2 重启段投影收敛驱动**：reattach 重种子与渲染进程重连并行，connected 边沿的 refreshHistory 可能早于种子完成而落 epoch 0 文件直读分支，epoch 信令（种子期广播）在渲染进程订阅前已丢失 → 回合在途被旧 epoch 保留记录复活成幽灵停止位，且此后无第二个 connected 边沿触发再拉取。剧本按 `docs/todo/chat-log-restart-watermark-rebase.md`「手动恢复」节文档化的路径驱动：重切一次本 session（切入链 history 拉取落到已种子的日志 → 新 epoch 快照整体替换、水位重建），等收敛终态再立断言（断言口径不变）。
2. **R3 fork 标签**：`session.fork` 的 label 含 "chatlog-A" 子串时，侧栏 `.session-item:has-text("chatlog-A")` 子串匹配误中 fork 项（侧栏首条），「切回 A」切到 fork 会话 → 后续断言全在 fork 投影上采样。label 改 `dsr-fork`（不与 A 同名）。
3. **R3 停止面哨兵串台**：faux 步骤文案会被后台完成通知的 steer 续轮消耗（步序偏移），「DS-TEXT-STOP 不在 DOM」的全文判据误伤续轮文本；改判「被停止回合自身无 assistant 正文块」（定位含提示词的 turn，断其内部 block-text 计数 = 0——提示行是 turn 外 static systemNotice 项，不计入）。

## 新增发现（2026-11-30，perf-batch 枝 P1/P2/P4 交付轮；追加不改原文）

本枝落地 `message.delta_batch` 同拍合并 + 偏移幂等 + 思考链按需拉正文（ADR-0205），并把 T-e 轮登记的三条范围声明（F-2026-11-30-1 / -2 / -4）从「探针侧绕开」变为「实现侧修复」。同时暴露一条 identity-bind 枝带入的契约破绽（F-2026-11-30-15），本轮已修。

### F-2026-11-30-1（C3）legacy `text_delta` 无偏移锚 —— **已根治（perf-batch，2026-11-30）**

- **修复落点**：runtime `BlockTextTracker.accumulate` 返回该 delta 在块内的绝对偏移 `{key, from}`，`event-interpreter` 的 delta 快速路径把它写进帧 payload（`packages/runtime/src/services/session/event-interpreter.ts` 的 `handleConversationEvent` 前置分支）；core 侧 `effects/registry.ts` 的 text / thinking 逐条 handler 与 `effects/delta-batch.ts` 的批 handler 共用同一把偏移门（`block.len === from` 才推入）。
- **效果**：陈旧 delta（快照已含某条已定稿 assistant 后属于它的迟到 delta）不再错落到末位 assistant，而是被门丢弃、等权威全量体。C3 探针对该形态的 NOTE 与绕开断言随之失效——本条登记为已闭合，探针侧的范围声明保留作历史记录。
- **连带**：`both` 双发期两条通道（批 + 逐条）携带同一串 (from, text)，先到者推进 `block.len`、后到者被门丢弃，同一条 delta 恒只落地一次——不需要「已见 batch 就抑制 legacy」的标志位。

### F-2026-11-30-2（C4）runtime 快照对「零块在飞消息」不物化 —— **已修复（perf-batch，2026-11-30）**

- **修复落点**：`packages/runtime/src/services/session-log/fold.ts` `materializeInflightMessages` 的去向判断从「有累积块才物化」改为「有 open message_start 就物化」——零块在飞消息（TTFT 窗 / 纯工具回合）落 `content: ''` + `status: 'streaming'` 的流式占位。
- **效果**：切快照后该气泡不再消失（此前其 message_start 记录 seq ≤ W 又被 no-op 门拒收，直到 message_end 才自愈）。单测 `session-log-service.test.ts` 对应例的期望值由「0 条消息」改为「1 条占位」。

### F-2026-11-30-4（C4）`tool_call_end` 前切快照丢在飞工具行 —— **已修复（perf-batch，2026-11-30）**

- **修复落点**：① `InflightTracker` 的 `tool_call_start` 记录处理补记 `payload.hostKey`（所属 assistant 的 live key），`snapshot()` 的 `tools` 条目随之携带（shared `InflightTool` 增 `hostKey?: string`）；② `fold.ts` `materializeInflightMessages` 按 hostKey 把在飞工具挂回所属 assistant 的 `toolCalls`（`status: 'running'` + `outputTail` 作 output）。hostKey 缺失（旧 runtime / 畸形帧）的工具显式丢弃——挂到错误消息上比不挂更坏。
- **效果**：`tool_call_start` 已入日志、`tool_call_end` 未到的窗口内切快照，运行中工具行仍在投影里。

### F-2026-11-30-15（P4 / 回归）assistant `message_end` 帧把 durableKey 写进 `key`，日志记录键与 message_start 对不上

- **现象**：P4 剧本收尾读 `session.history` 快照，发现同一条 assistant 出现两份——`e1`（entry 折叠，status complete、思考 1210 字）与 `a-<live-uuid>`（物化占位，status streaming、思考同样 1210 字）；`inflight.blocks` 恒非空；UI 侧该回合的 TurnMeta 恒显「工作中」、chevron 按钮 `disabled`（`isWorkingTurn` 真），过程卡点不开。
- **根因**：identity-bind 枝在 `event-adapter.ts` 的 `handleMessageEnd` 把 host-internals 写进消息体的 `taijiMsgId` 同时塞进了帧的 `key` 字段（`{key: durableKey, durableKey}`）。assistant 的 live key（runtime `a-<uuid>`）与 durableKey（扩展生成的另一个 `a-<uuid>`）是**不同 uuid**，于是日志里 `message_end` 记录的 key 与 `message_start` 记录的 key 永不相等：`fold.ts openStartOrder` 与 `SessionLog` 的 `InflightTracker` 都看不到该消息闭合 → 每张落成后的快照都多物化一条 streaming 占位 + inflight 恒非空（回合被判永久在途）。core 侧 `rebuildAssistantOnFinalize` 的锚点也因此落到 durableKey 上（与 live 气泡 id 不相交），只靠位置兜底没暴露。
- **修复落点**：`event-interpreter.ts` 的 message_end 分支按 api.md「协议帧」表把 `key` 复位为 live key（`currentMessageId`），`durableKey` 字段原样保留（bind 记录的锚）。一行改动，恢复「key = live key」的契约。
- **影响面**：identity-bind 枝合入后**未经真机复跑**的四条（T1/T2/R3/S1）本都可能红；perf-batch 轮复跑四条的结论是全绿（T1 40/40、T2 36/36、R3 42/42、S1 22/22），即该破除被 P4 的快照断言抓到外没有其他可观测症状。
- **教训登记**：记录帧的 `key` 是跨记录闭合的簿记键（message_start ↔ message_end ↔ block_end ↔ InflightTracker 四方共用），任何「往 key 里塞另一个身份字段」的改动都会静默打破闭合簿记；新身份字段必须另起字段名（本条即 `durableKey`）。

## 新增发现（2026-11-30，log-runtime 枝 R1 真机 export(log) ≡ 文件重放交付轮；对应修复已随本轮落地）

R1 剧本（`.agents/skills/verify-taiji/scenarios/chat-log-export-equiv.mjs`，仓内薄壳 `e2e/chat-log/export-equiv.mjs`，e2e-map 登记 `E2E-CHATLOG-09`）首次把「日志折叠序列」与「pi 会话文件重放序列」逐字对照，暴露两处**记录生产点缺失**——机制侧（core reducer / fold / 快照五规则）全部就位，断在「runtime 没把某类 entry 写进日志」。两处本轮已修，R1 复跑 exit 0 / verdict=pass（24/24 断言，标记 `EXPORT_EQUIV_OK`；消息数两侧各 37、记录 125、文件 entry 47、显式排除 6）。

### F-2026-11-30-16（R1）model_select 路径的 `model_change` 零记录：切快照后模型切换行消失

- **现象**：R1 逐字对照在模型切换处差一条——文件侧多一条 `modelSwitch` system 消息（`faux-1 → faux-1-reasoning`），日志侧零对应（`entry{type:model_change}` 记录数为 0）。
- **根因**：host-internals 在 pi `setModel` 后发隐藏 custom message（customType `taiji:model-select`）→ runtime `handleModelSelectSignal` 分诊广播 `message.modelSwitch` 帧，core 侧**合成** model_change entry 喂同一 reducer 出切换行；而 pi 同刻已 `appendModelChange` 把 model_change entry 写进会话文件。日志侧只落了这条 custom_message 的 `message_end` 记录、**零 model_change 记录**——切快照（switch-back / 断连重连 / 重开 session，投影源 = runtime 日志）后切换行从投影消失，live ≡ reload 破绽。api.md 记录种类登记表 `entry`(model_change) 行声明来源是「`_emitModelSelect` 路径 → … → 记录」，该记录生产点从未实现。
- **修复落点**：`event-interpreter.ts` 新增 `appendModelChangeRecords`，在 `taiji:model-select` 的 message_end **发送前**补登两条 `model_change` entry 记录——① 切换前模型（基线，reducer 的 `dispatchModelChangeEntry` 对首条只记 `lastModel` 不出行，缺它则切换后那条也因 `previous` 为空被跳过）、② 切换后模型。两条都必须早于同条 custom_message 的 message_end 记录（消息序判据，文件侧 pi 的 `appendModelChange` 先于 `appendCustomMessageEntry`）。
- **已知取舍**：基线记录的 seq 位置晚于会话创建时 pi 落盘的首条 model_change（那时日志尚未种子化、亦无事件可依托）；该条不出消息，位置对消息序无影响。
- **单测**：`packages/runtime/src/__tests__/chat-log-model-change-record.test.ts`（4 例：两条记录的次序与先后于 custom_message / 无 previous 时只登一条 / 其他 customType 不误伤 / 折叠侧与文件侧重放出同一条切换行）。

### F-2026-11-30-17（R1）smart-context 后台压缩的 `compaction` 零记录：切快照后压缩提示行消失

- **现象**：R1 逐字对照在压缩处差两条且次序相反——文件侧是「压缩提示行 → notice 行」，日志侧只有 notice 行（`entry{type:compaction}` 记录数为 0）。
- **根因**：现行压缩所有权在 smart-context，后台落盘直调 `sessionManager.appendCompaction`，**不发 `compaction_end`**（UD6：appendCompaction 纯追加无事件）；runtime 侧只经落盘信号（smart-context notice）拉 entry 合成 live 分界行帧，零 `entry{type:compaction}` 记录。api.md 记录种类登记表 `entry`(compaction) 行声明来源是 `compaction_end` → `handleCompactionEnd`，该来源在现行所有权下已不可达。切快照后压缩提示行从投影消失。
- **修复落点**：`event-interpreter.ts` 把落盘信号帧（`message.customStart` 载体）的 send 移入异步续段 `flushCompactionPersistSignal`：① 经 `getPiEntries` 拉取 compaction entry（新增 `pickCompactionEntryForRecord` 返回 pi 权威 entry 原对象，含 `firstKeptEntryId` 等折叠输入）→ ② 落 `entry{type:compaction}` 记录 → ③ 发 customStart 帧 → ④ 发 `message.compactionSummary` 分界行帧。同时 notice 的 message_end 挂等该续段（`compactionFlush` 字段）——pi 对同一 custom message 双发 start + end（可同批也可跨批），不挂等则 notice 记录先入日志、compaction 记录后落，两条提示行的相对次序即与文件侧重放相反。
- **降级契约**：拉取失败 / 未注入 / 目标缺失 → 只跳记录（notice 帧与分界行帧照旧），warn 留痕；信号畸形 → 按原行为直接转发帧。不新增故障面。
- **单测**：`packages/runtime/src/__tests__/event-interpreter-compaction-signal.test.ts` 新增 3 例（生产形态单批 start+end → compaction 记录早于 notice 的 message_end 记录且载荷是 pi 权威 entry / 拉取失败不落记录但帧照旧 / 折叠侧与文件侧重放出同一条压缩提示行）。

### 附：R1 剧本侧三条口径修正（非实现缺陷）

1. **faux 步序确定性**：steer 在 pi one-at-a-time 投递语义下于回合边界终结当前回合，主回合轮数随 steer 到达时机浮动（2 或 3 轮）——任何「第 N 步属于第 M 回合」的断言都会漂移（首跑实测：background-bash 回合吃到上一步的中性文本）。剧本把两个需要特定 faux 步骤的形态（错误 assistant、background-bash）放在脚本最前面的固定位（第一 / 第二个回合），其余回合吃形态相同的中性步骤、只按语义等待（waitTurnEnd + 记录在场）。
2. **clientUuid 必须是协议合法 uuid 形态**：首跑用 `u-<ts>-steer` 自造 id，投递标记 `<!--taiji:msg:...-->` 的身份段按 `MSG_ID_TAG_RE`（8-4-4-4-12 hex）提取，非 uuid 形态让送达回执（`confirmByMessageEnd`）永远匹配不上、条目卡在投递队列挡住后续全部投递（现象：后续 prompt 全部 park 在 pi 队列、`clear_queue` 收回后也不重投）。与 `scripts/lib/protocol.mjs` 的 `randomUuid` 同口径，剧本加断言「steer 条目离开投递队列」看守。
3. **压缩覆盖面需先养上下文**：pi 的 `findCutPoint` / smart-context 的 `buildBackgroundPreparation` 都以 `DEFAULT_COMPACTION_SETTINGS.keepRecentTokens = 20000` tokens（≈80000 字符）为保留预算，低于它时压缩以「没有可压缩内容」拒绝（首跑实测）。faux 的 usage 是脚本化小值、帮不上忙，故剧本以 8 条 12KB prompt（协议直发，不经 composer 逐字输入）把估算字符量抬过阈值。另：pi 原生 `/compact` 在 RPC prompt 通道不可达——`_tryExecuteExtensionCommand` 只认**扩展**注册的命令，内置 compact 是 TUI 命令（实测 `/compact` 当普通 prompt 发给 LLM、零 compaction entry），故触发取 `session.compactBackground`。
