# D2 论据核实 · 方案前提簇（premises）

核实范围：design.md「方案依赖的论据清单」中除接口簇（FL-10 静态断言、`get_entries` 语义）与环境簇（命令实测）认领条目外的全部前提，外加三条性能前提的只读实测采样。只读：未改任何生产文件；探针脚本与输出在 `probe-premises/`。

环境：pi 1.0.0 dist（`node_modules/@earendil-works/pi-coding-agent`，与运行时编译二进制是否一致由基线已核，本簇未复核）；Node v24.11.1；darwin arm64；会话文件来自 `~/.taiji/agent/sessions/`（只读）。采样日 2026-12-01。

采样对象（三个真实会话文件，下文以 F1 / F2 / F3 指代）：

| 代号 | 文件 | 字节 | 行数 |
|---|---|---|---|
| F1 | `--Users-zhushanwen-Code-melonDS-android-workspace--/2026-10-19T16-32-52-608Z_01a15502-….jsonl` | 42,399,771 | 6,355 |
| F2 | `--Users-zhushanwen-Code-tai-ji-workspace-fix-chat-duplicate-msg--/2026-11-28T13-22-13-682Z_01a22252-….jsonl`（基线文档引用的事故分析源会话） | 13,544,280 | 3,576 |
| F3 | `--Users-zhushanwen-Code-tai-ji-workspace-dev-0.13.8--/2026-12-01T07-04-02-785Z_01a2306a-….jsonl` | 3,435,089 | 1,055 |

真机最大会话 6,355 行，没有 1 万条量级的真实文件；万条量级用 F1 真实 entry 重复拼接（id 加后缀保唯一）外推，已在结果里标「合成」。

---

## §1 采样结果表

### 1.1 尾读耗时（探针 `tail-read-timing.mjs`，每情形 200 拍，页缓存热）

单拍 = `statSync` → `readSync(游标, 新增字节)` → 按换行切行 → 逐行 `JSON.parse`。静态文件用「游标落在第 k 行起点、读到第 k+N 行起点」模拟「本拍新增 N 行」。

| 文件 | 情形 | p50 | p99 | max | 结论 |
|---|---|---|---|---|---|
| F1 | 无新增字节（只 stat） | 1.5 µs | 13.3 µs | 338 µs | 可忽略 |
| F1 | 新增 1 行（均 4.6 KB） | 7.4 µs | 357 µs | 364 µs | 阈值内 |
| F1 | 新增 8 行（均 33 KB） | 48.5 µs | 906 µs | 1,325 µs | 阈值内 |
| F1 | 超大行 1～2.9 MB：只读 | 95 µs | 319 µs | 523 µs | 省略正文后阈值内 |
| F1 | 超大行：读 + `toString` + 切行 | 129 µs | 1,135 µs | 1,861 µs | 临界 |
| F1 | 超大行：读 + `JSON.parse` | 387 µs | 1,475 µs | **2,306 µs** | 超阈值 |
| F1 | 超大行：正则取 `id` / `type` | 0.25 µs | 1.5 µs | 63 µs | 可忽略 |
| F2 | 新增 1 行 | 6.8 µs | 98 µs | 470 µs | 阈值内 |
| F2 | 新增 8 行（均 25 KB） | 46.7 µs | 670 µs | 1,203 µs | 阈值内 |
| F2 | 超大行 1.29 MB：读 + `JSON.parse` | 437 µs | 493 µs | 554 µs | 阈值内 |
| F3 | 新增 1 行 | 7.2 µs | 74 µs | 610 µs | 阈值内 |
| F3 | 新增 8 行（均 27 KB） | 63.3 µs | 309 µs | 1,169 µs | 阈值内 |

结论：**非功能设计「每拍 p99 小于 2 ms」成立，但成立条件是「超阈值行不进 `JSON.parse`」**——常规行 p99 在 0.07～0.9 ms，余量 ≥ 2 倍；含 MB 级行且全文解析时 max 2.3 ms 已越线，省略正文后回到 0.3 ms 内。采样只含文件侧读取与解析，不含配对摘要（见 1.4）。

### 1.2 `get_entries{since}` 的 pi 侧内存成本（探针 `get-entries-cost.mjs`，200 次）

复刻 `rpc-mode.js:503-513` 三步：`getEntries()`（`fileEntries.filter(e => e.type !== "session")`，全量复制数组）→ `findIndex(e => e.id === since)`（since = 尾 id → 全量扫）→ `slice`（空数组）。

| 数据 | 条数 | filter p50 / p99 | findIndex p50 / p99 | 合计 p50 / p99 |
|---|---|---|---|---|
| F1 真实 | 6,355 | 91 / 127 µs | 51 / 70 µs | **142 / 193 µs** |
| 合成（F1 重复拼接） | 10,000 | 147 / 526 µs | 166 / 429 µs | **312 / 956 µs** |
| 合成 | 20,000 | 283 / 903 µs | 234 / 551 µs | 520 / 1,457 µs |

结论：**每快照一次可接受，无需降为「导航后才取」**。万条量级 p50 0.3 ms、p99 1 ms，`since` 把序列化量压到零，只剩 pi 进程内存里的两次线性扫。两项佐证：① 现行 `trace-sync.ts` 的 `syncTraceEntries` 已在每条 `message_end` / `entry_appended` 后调 `get_entries(since)`（`trace-sync.ts:291`），每事件一次的先例已在生产运行；② 本探针不含 RPC 往返延迟，往返成本由 U4 的 `session.history` 往返采样（F-N1）端到端覆盖。

### 1.3 单行字节分布（探针 `line-size-dist.mjs` + `threshold-refine.mjs`）

| 文件 | p50 | p95 | p99 | p99.9 | max | > 64 KB 行数（占比） | 含图行数（p50 / max） |
|---|---|---|---|---|---|---|---|
| F1 | 1,196 B | 7.7 KB | 114 KB | 909 KB | 2.95 MB | 150（2.36 %） | 51（183 KB / 2.95 MB） |
| F2 | 1,270 B | 9.9 KB | 35 KB | 188 KB | 1.29 MB | 25（0.70 %） | 1（1.29 MB） |
| F3 | 1,699 B | 10.2 KB | 20 KB | 176 KB | 176 KB | 2（0.19 %） | 0 |

含图行全部是 `message:toolResult`（单图 base64 块）。不含图的大行按来源：`compaction` 188～233 KB、`custom` 136～176 KB、`message:system` 90～176 KB。

候选阈值下被省略行的构成（`threshold-refine.json`）：

| 阈值 | F1 省略（含图 / 不含图） | F2 省略（含图 / 不含图） | F3 省略（含图 / 不含图） | 不含图被误伤的类型 |
|---|---|---|---|---|
| 128 KB | 45（35 / 10） | 24（1 / 23） | 2（0 / 2） | compaction、custom、system |
| 192 KB | 23（21 / 2） | 3（1 / 2） | 0 | compaction |
| **256 KB** | 16（16 / 0） | 1（1 / 0） | 0 | 无 |
| 512 KB | 14（14 / 0） | 1（1 / 0） | 0 | 无 |

结论：**`TAIL_READ_INLINE_MAX_BYTES` 建议 256 KB**。它是三个文件里最小的不误伤不含图行的 2 的幂阈值（不含图行实测最大 233 KB 的 compaction）。再大会让 130～256 KB 的 35 条含图行进全文解析（每条 0.2～0.4 ms，仍在预算内）；再小会把 compaction 摘要、custom、system 消息也省略正文，这些类型的消费方需要全文。design.md 说阈值「与 `session.history` 现有 `maxBytes` 的单行上限同量级」——现状没有单行上限：`HISTORY_BUDGET.MAX_BYTES = 640 KB` 是整窗预算（`constants.ts:474-482`），`pickWindowRange` 对首个 turn 豁免字节条件（`history-reader.ts:151-153`），单条 3 MB 图行在窗口里是整体放行的。图片上限 `IMAGE_LIMITS.SINGLE_MAX_BYTES = 20 MB`（`constants.ts:149`）决定超阈值行的上界（base64 后约 27 MB）。

### 1.4 配对摘要成本（探针 `pairing-digest-cost.mjs`，F1 最大行 2.95 MB 含图 toolResult，100 次）

| 步骤 | p50 | p99 |
|---|---|---|
| `JSON.stringify(message)` | 1.07 ms | 2.62 ms |
| + sha256 | 2.15 ms | 4.14 ms |
| + FNV-1a 32 位 | 3.16 ms | 4.66 ms |

结论：**对超阈值行算摘要本身就越过 2 ms 预算**（1.4 项与 1.1 项合起来：读 + 解析 + 序列化 + 哈希 ≈ 3～6 ms，且 stdout 侧还要再算一次）。design.md §6 步骤 3 第 4 点让超阈值行「只登记 `{ordinal, entryId, type}`」但没说它的 `message_end` 如何配对——摘要需要全文，与「不读正文」冲突。登记为未核实风险 PR-01（§4）。

---

## §2 论据核实记录

分类口径：「已核实」= 本簇本次读源码 / 跑探针确认；「复核一致」= D1 已亲核、本簇重读结果相同；「分类」= 归接口簇 / 环境簇 / 流程文档，本簇不核；「推翻」= 论据与现状不符。

### 2.1 FL-10 下游前提：交错窗口的存在性与量级（静态推演）

原文（`dist/core/output-guard.js:67-71`，`dist/core/agent-session.js:637-641`、`:734-753`，`dist/core/session-manager.js:794-820`）：

```js
// output-guard.js:67-71
export function writeRawStdout(text) {
    if (text.length === 0) {
        return;
    }
    rawStdoutWriteTail = rawStdoutWriteTail.then(() => writeRawStdoutChunk(text));
// agent-session.js:637-641
    _emit(event) {
        for (const l of this._eventListeners) {
            l(event);
        }
    }
// agent-session.js:734-753（节选）
        await this._emitExtensionEvent(event);
        this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
        // Handle session persistence
        if (event.type === "message_end") {
            let entryId;
            if (event.message.role === "custom") {
                entryId = this.sessionManager.appendCustomMessageEntry(...);
            }
            else if (event.message.role === "system" || ... "user" || "assistant" || "toolResult") {
                entryId = this.sessionManager.appendMessage(event.message);
            }
// session-manager.js:794-820（节选）
    _persist(entry) {
        ...
        else {
            appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
        }
    }
    _appendEntry(entry) {
        this.fileEntries.push(entry);
        this.byId.set(entry.id, entry);
        this.leafId = entry.id;
        this._persist(entry);
    }
```

推演（全部标注「推断」）：

1. **文件严格先于 stdout，是结构而非巧合**。`_emit` 同步调用 listener（`rpc-mode.js:265-266` → `output()` → `writeRawStdout`），真实写入挂在 promise 微任务上；`_emit` 返回后**同一同步段内无 await** 直接 `appendMessage` → `appendFileSync`。微任务只在同步段结束后运行，所以文件行在内核页缓存可见的时刻早于 stdout 写入发起的时刻。基线事实 9 把它写成「实现上的巧合」，对 pi 1.0.0 偏弱：顺序由代码结构决定；但确实不是契约，pi 语义登记 + 版本门禁仍然必要。
2. **「stdout 领先文件」对五类持久化角色不可达**。user / assistant / toolResult / system / custom_message 走第 1 条路径，runtime 收到 `message_end` 时该行已完整落盘，状态表第 254 行「`message_end` 到达时该行未写完」在 pi 1.0.0 下只剩三条残余路径：(a) 会话无文件（`persist=false` / `sessionFile` 为空）；(b) runtime 游标指向的路径 ≠ pi 实际写入路径；(c) pi 升级后改变顺序。规则 3（`message_end` 无序号 → 待确认层）是防御路径，不是常态路径；F-C3 / F-C5 的半行用例只能用合成 fixture 构造。
3. **「文件领先 stdout」是常态，且比 design.md 说的更广**。runtime 侧一拍 = 一条 stdout 行一个回调（`rpc-client.ts:467` `attachLfOnlyLineReader(proc.stdout!, (line) => …)`，LF-only 逐行分帧；`delta-batch-coalescer.ts:161` 的 `queueMicrotask` 是同拍边界），每拍尾读一次。pi 在 runtime 处理 `message_end(A)` 期间已落盘的 B 行会被尾读看到而进未配对缓冲。量级：每条消息一行，深度 = pi 领先 runtime 的消息数，典型 0～2；受 stdout 管道缓冲与 pi 的 backpressure 等待（`rpc-mode.js:271-273` `session.agent.subscribe(async () => { await waitForRawStdoutBackpressure(); })`）限制；runtime 长时间阻塞时无上界，所以缓冲上限 + 超限走快照是必要兜底。
4. **触发面不止「快流式」**。三条常态路径都会填未配对缓冲：① 工具秒回（assistant 带 toolCall 落盘 → toolResult 落盘，两行相邻）；② U1 裁决恢复的 `taiji.client-msg-id`：扩展在 `message_end` 扩展事件里 `appendEntry`，custom 行落盘**先于** user 消息行（`_emitExtensionEvent` 在 `_emit` 之前），runtime 在 `entry_appended{custom}` 拍尾读会同时看到 custom 行与 user 行；③ `_appendCustomMessage`（`agent-session.js:1785-1789`）先落盘再 `_emit(message_start / message_end)`，`message_start` 拍尾读已见该行。
5. **静默追加清单核对**。`recordBashResult`（`agent-session.js:3084-3106`）与 `_flushPendingBashMessages`（`:3126-3134`）直接 `appendMessage(bashMessage)`，不发 `message_start` / `message_end`；`appendLabelChange` 调用点（`:3288`、`:3301`）后无 `entry_appended`；`appendCompaction`、`appendModelChange`、`appendThinkingLevelChange` 同样只有落盘。design.md 第 264 行「静默追加的 entry」清单与 dist 一致。
6. **特例角色**。`navigateTree`（`agent-session.js:3161-3165`）在 `isStreaming` 时抛错——路径变更不会发生在流式中。`navigateTree` 函数体只调 `_extensionRunner.emit`（`:3306-3308` 的 `session_tree` 是扩展事件），没有 `_emit`——stdout 确实无事件（FL-08 待 D2 项核实）。

### 2.2 FL-01～40 逐条

| 编号 | 论据 | 分类 | 证据 |
|---|---|---|---|
| FL-01 | `message_end`：先扩展事件，再公开事件，之后 `appendMessage` | 复核一致 | `agent-session.js:734-753` 重读，与 §2.1 粘贴一致 |
| FL-02 | 落盘：首 flush 前缓冲、首次 `openSync(wx)` 全量写、之后 `appendFileSync` | 复核一致 | `session-manager.js:794-820` 重读 |
| FL-03 | `_appendEntry` 先 `push` 再 `_persist`；`appendMessage` 内 `generateId` | 复核一致 | `session-manager.js:815-836` 重读 |
| FL-04 | `entry_appended` 发出点仅 5 处 | 复核一致 | `grep` 结果 179 / 464 / 627 / 835 / 2689，与 D1 一致 |
| FL-05 | RPC 模式 stdout 写入是异步 promise 链 | 复核一致 + 推演补强 | `output-guard.js:67-71` 重读；时序结论由「巧合」修正为「结构」，见 §2.1 第 1 点 |
| FL-06 | `message_update` 出口改写成纯增量 | 复核一致 | `json-event.js:16-27` 重读；`message_end` 等其他事件原样返回（`:17-18`），是 FL-10 静态断言成立的前提之一 |
| FL-07 | `get_entries` 先 `getEntries()` 再 `findIndex` 再 slice | 已核实（含采样） | `rpc-mode.js:503-513` 重读；`getEntries()` = `this.fileEntries.filter((e) => e.type !== "session")`（`session-manager.js:1107-1109`）确为全量复制；成本见 §1.2 |
| FL-08 | 带标签 / 无标签导航形态；stdout 无事件 | 已核实 | `rpc-mode.js:240-245` 透传 `label: options?.label`；`navigateTree` 函数体无 `_emit`（§2.1 第 6 点） |
| FL-09 | `_rewriteFile` 三处调用点均不在流式中 | 已核实 | `grep` 结果：定义 `:754`，调用 `:678`（路径无效新建）、`:723`（版本迁移）、`:1283`（fork）；三处上下文已读 |
| FL-10 | stdout 帧 `message` ≡ 文件行 `message` | 分类：接口簇 | 本簇只核下游前提（§2.1）；补充一条支持证据：`toJsonEvent` 对 `message_end` 原样返回同一对象（`json-event.js:17-18`），`_emit` 对 `message_end` 不复制（`agent-session.js:735`） |
| FL-11 | event-adapter 注释「事件流顺序 ≡ entry 追加顺序」「id 恒缺省」 | 复核一致 | `event-adapter.ts:1311`、`:1314` 重读，原文一致 |
| FL-12 | `TurnIndexStore` 续扫与残尾处理可复用为尾读器行解析 | 已核实（共用性 = 部分） | `ensureFresh` 是 `async`（`turn-index-store.ts:146-148`，经 `runGuarded`），带 sidecar 落盘（`commitToDisk :375`）与全量重建；行扫描经端口 `ITurnIndexScanner`（`services/ports/turn-index-scanner.ts:18`，实现 `infra/pi/turn-index-scanner.ts`）。可共用扫描器的切行纯函数，不能共用入口——尾读要求同步、无落盘 |
| FL-13 | `pickWindowRange` 按 limitTurns / maxBytes 选窗 | 已核实（附限制） | 签名 `history-reader.ts:159` `(turns: readonly TurnIndexTurnRecord[], endIdx, limitTurns, maxBytes)`；输入是 turn 索引（文件线性序的 sidecar），不是 `parentId` 链。导航后活跃路径 ≠ 文件尾时没有现成选窗函数，design.md §6 步骤 B③ 「现有 `pickWindowRange`」只对活跃路径 = 文件尾成立。现有可复用的是 `computeActivePathEntries(entries, leafId)`（`entry-tree-builder.ts:296-309`），做的是裁剪不是选窗。登记 PR-05 |
| FL-14 | `handleSessionHistory` 为 async，reply 可能乱序 | 已核实（可达性变化） | `session-message-handler.ts:838` `private async`；函数体只有一处 `await this.ctx.sessionService.getHistory(...)`（文件直读路径），日志切快照路径从切源到 reply 零 await。新设计在主路径前置 `await get_entries{since}`（R-6）后，活跃会话的快照请求也获得 await 间隙——乱序从「仅未种子化路径可达」变为「全部可达」，由规则 1 三元比较兜底 |
| FL-15 | `runStartupReattach` 与渲染端订阅并行 | 已核实（附风险） | `index.ts:1896` `void runStartupReattach({...})`；`subscription-state.ts:535` `resubscribeAll` 遍历订阅态直接 `subscribeSession(sessionId, fromSeq)`。新设计的快照主体不依赖 pi 存活，但步骤 A 的 `get_entries` 需要 pi 进程——reattach 未完成时该 RPC 失败，design.md 没写这一支的降级。登记 PR-06 |
| FL-16 | `applySnapshotTo` / `applyRecordAt` 承载五规则 | 已核实 | `store.ts:537` `function applySnapshotTo(sessionId: string, snapshot: HistorySnapshot, window?: HistoryWindow)`；`:781` `function applyRecordAt(sessionId: string, st: SessionFoldState, seq: number, frame: ServerMessage)` |
| FL-17 | `applySeqGap` / `evalSeqGap` / `subscribeSession` 以总线 seq 为基线 | 已核实 | `route-inbound.ts:207` `function applySeqGap(sid: string, msg: ServerMessage): boolean`；`subscription-state.ts:227` `export function evalSeqGap(msg: { seq?: number }, state)`；`:327` `export async function subscribeSession(sessionId: string, fromSeq?: number, reason?: ResyncReason)` |
| FL-18 | `mergeBaselineWithLive` 生产代码零命中 | 已核实 | 全仓 grep 只命中 `btw-replay.ts:7`（注释）与 `core/probes/chat-log/static-scan.mjs`（缺席检查探针自身） |
| FL-19 | `finalized-rebuild.ts:136-140` 规则 2 已退役 | 已核实 | 原文：`// [chat-log T-a2] 规则 2 退役：status 按记录派生——message_end 应用即终态，与重放侧 buildMessage 同口径` |
| FL-20 | runtime 已 import core `apply-entry` 群 | 已核实 | `message-converter.ts:28-33` `import { applyEntry, createInitialChatViewState, replayEntries } from '../../../../core/src/domain/chat/apply-entry.js'` |
| FL-21 | `buildClientUuidMap` 读两源 | 已核实 | `entry-tree-builder.ts:89` `buildClientUuidMap(customDataEntries)` 读 `taiji.client-msg-id`（`:61` `CLIENT_MSG_ID_TYPE`）；`:117` `buildClientUuidMapFromMessages(entries)` 读 `message.taijiMsgId`；注释 `:113`「合并时新字段优先」。读方 15 个非测试文件（core apply-entry / convert / effects、runtime entry-tree-builder / event-adapter / rpc-client / event-interpreter / revoke-orchestrator、shared message-metadata / protocol 等）。U1 恢复写入后读侧零改动 |
| FL-22 | dev-0.13.8 msg-id-mapper 以 `pi.appendEntry` 写映射；当前分支已删 | 已核实（当前侧） | 当前 `msg-id-mapper.ts:14-17`：「旧形态经 `pi.appendEntry("taiji.client-msg-id", ...)` custom entry 写映射的整条路径已退役（writeMapping / flush / awaitingUserPersist 三重安全网一并删除）」；`:19-20`「旧文件兼容读…保留在 runtime entry-tree-builder」 |
| FL-23 | `navigateTree` 的 taiji 调用点 | **推翻** | 全仓（`extensions/shared`、`extensions/universal`、`extensions/taiji`、`packages/runtime/src`）grep `navigateTree`：**实际调用 1 处** `extensions/taiji/host-internals/src/host-commands.ts:67` `await ctx.navigateTree(entryId, { summarize: false, label: 'taiji:revoked' })`（带标签）；其余 11 处命中全是注释（session-path:38、plan:129、subagent-workflow:26、smart-context:122、goal:91、host-commands:54/56/60、session-entry-mapper:164、session-api:339、revoke-orchestrator:7/40/375、message-dispatcher:278）。design.md 第 74 行「taiji 自带扩展…是否带标签待 D2」→ 无标签调用点 0 处。pi 内置调用点在 print / interactive 模式，taiji 走 RPC 模式不经它们。无标签导航只剩第三方扩展与未来代码两条来源，F-C5 断链用例须用合成 fixture 或测试扩展 |
| FL-24 | live 专任帧是否同时由某 entry 类型承载 | 已核实（清单可定稿） | 四帧：`message.bashResult`（`effects/registry.ts:776`、`bash-effects.ts:123/182`，已走 `applyEntryFrame` 构造 bashExecution entry 喂 reducer）、`message.customStart`（`registry.ts:780`，同样 `applyEntryFrame`，`store.ts:1323-1327`）、`message.modelSwitch`（`registry.ts:817`，消费点 `store.ts:999` `getLastModel`、`effect-types.ts:84`）、`message.compactionSummary`（`registry.ts:844`，读 payload `readers.ts:59`）。另 `useChat.ts:879` 处理 `bashResult`。前两帧已与重放同 reducer，退役只是去掉「先合成 entry 再喂」的中间步；后两帧有独立 effect，退役需确认 `model_change` / `compaction` entry 经 `applyEntry` 产出同一 Message（`apply-entry.ts:762-766` 有 case） |
| FL-25 | pi `entry_appended` 在 runtime 的现有职责 | 已核实 | `event-adapter.ts:1699` `handleEntryAppended`：① 任何完好的 entry 先记 `chat-log-entry`（对话日志职责，待退役）；② `type === 'custom'` 且 customType 为 string → `record-entry-appended`（其它域派生缓存失效）；③ `DISPATCHER.set('entry_appended', withTraceTrigger(...))`（`:1832`，trace 增量触发）。①退役后 ②③ 不受影响 |
| FL-26 | `deliveredToolResultIds` 承接 toolResult 双喂 | 已核实 | `apply-entry.ts:136` `deliveredToolResultIds: Set<string>`；注释 `:130-134`「首次投递后记账…同 toolCallId 后续投递 no-op——pi 对同一 toolResult 双发两个事件、taiji 两条帧各喂本 reducer 一次」 |
| FL-27 | `Message` 类型字段全集 | 已核实 | `packages/shared/src/message.ts:802-948`：`id`、`role`、`content`、`status`、`toolCalls?`、`thinking?`、`contentBlocks?`、`textChunks?`、`usage?`、`timestamp`、`endedAt?`、`textFinalized?`、`fileChanges?`、`isInterrupted?`、`error?`、`compactionSummary?`、`modelSwitch?`、`branchSummary?`、`customType?`、`display?`、`handoffInstruction?`、`bashExecution?`、`images?`、`details?`、`piEntryId?`、`durableKey?`、`liveOnly?`。后两个字段是现行分支 identity-bind 的产物，随 `message.bind` 退役一并删除 |
| FL-28 | `InflightTracker` / `BlockTextTracker` 可承载在途三态 | 已核实（附迁移要求） | `InflightTracker` 原是 `session-log/session-log.ts:172` 的文件内 class（未单独导出）——已按迁移要求抽到 `services/session/`（`event-interpreter-inflight-tracker.ts:18`，filelog-retire 落地），原模块随删除消失（`BlockTextTracker` 同目录形态：`services/session/event-interpreter-block-tracker.ts:13`） |
| FL-29 | 重同步入口全集 | 部分核实 | `useSidebar.ts:568`、`:573` 两处 `registerAuxiliaryRefresh`；mobile `App.vue:43` import `refreshHistory`；`btw-replay.ts` 在场。「撤回后 `useChat.ts` 刷新」在 `packages/renderer/src/composables/features/chat/` 下无命中，路径待核（design.md 引用的 `useChat.ts` 在 core 域 `packages/core/src/domain/chat/useChat.ts`） |
| FL-30 | 两壳 `reconcileHistory` 参数形态 | 分类：接口簇 | 只记现状：两壳都是四参 `(sid, messages, window, meta)`（`useSidebar.ts:184`、`app-runtime.ts:267`），`meta` 已在 |
| FL-31 | ADR-0201 `turnInFlight` 与 `TURN_IN_FLIGHT_STATUSES` | 已核实 | 原文见 §2.3 R-3 |
| FL-32 | `occupancy` 状态主题的 turn 相位集合 | 已核实（引用修正） | `packages/shared/src/session-occupancy.ts:24` `export type SessionTurnPhase = 'idle' \| 'dispatching' \| 'generating' \| 'settling'`。design.md 写的 `message-bus.ts:269-288` 是 `STATE_TYPE_KEY_MAP` 对 `'session.occupancy': 'occupancy'` 的登记行（`:283`），不是相位类型所在 |
| FL-33 | `docs/pi-semantics.json` 条目格式与检查脚本 | 已核实 | 101 条，首条形态 `{id:"PS-01", claim, piAnchor:[{pkg, distPath, symbol, note}], guard:{type:"probe", test}, verifiedWith:"1.0.0"}`；`check-pi-semantics.mjs` 头注写明三段检查（schema / 探针存在性 / 版本一致）。既有探针 6 个（`pi-semantics-bundle-1/2/3`、`-model-channel`、`-skill-expansion-golden`、`-virtual-route`） |
| FL-34 | 约束 C-state-21～26、C-data-30、C-data-12 | 已核实 | 八条在场。执行方式：C-state-21 / 22 / 23、C-data-30 / 12 = `review-arch-boundary` / `review-data-governance`；C-state-24 = `machine` hook `scripts/check-chat-log-completeness.mjs`（其机器副本 `session-log/record-kinds.json` 随目录删除，hook 要同步改写）；C-state-25 / 26 = `machine` hook `static-scan.mjs` + 单测。改写范围：21 / 23 / 24 / 30 改文本；22 / 25 / 26 是交互层，不动；12 是「runtime 不写 pi JSONL」边界，保留 |
| FL-35 | 数据源登记 #99～#104 | 已核实（范围修正） | `data-source-registry.md:218-224`：#99 回合级在途标记、#100 会话日志本体、#101 提示行 + 回合级终态 + 纪元、#102 bind 待缺索引、#103 delta 出站合并簿记、#104 日志折叠状态。#99（`turnInFlight`，R-3 保留）与 #103（ADR-0206 保留）在新设计下内容不变，改写范围应收窄为 #100 / #101（去纪元部分）/ #102 / #104 |
| FL-36 | e2e-map E2E-CHATLOG-01～12 | 已核实 | `docs/testing/e2e-map.json` `rules` 数组含 12 条，形态 `{id, summary, scope[], layer, assets[{kind, ref}], trigger, …}` |
| FL-37 | verify-taiji runner 契约与 faux 旋钮 | 分类：环境簇 | — |
| FL-38 | 10 个场景实体与薄壳一一对应 | 分类：环境簇 | — |
| FL-39 | `render-sampling/` 与基线文件 | 分类：环境簇 | — |
| FL-40 | 运行配置 testCommand / typecheckCommand 只含 shared / core / runtime / ui | **推翻（已过时）** | 现行 `.tree-plant/chat-log-filelog.json` 的 testCommand 已含 `@taiji/renderer`、`@taiji/mobile-renderer`、`@zhushanwen/pi-host-internals`，typecheckCommand 同样补齐——U7 已落地。design.md FL-40 行的「亲核」记录早于修正，需同步文本 |

### 2.3 基线修订 R-1～R-12 的前提

| 编号 | 修订 | 依赖事实 | 核实状态 |
|---|---|---|---|
| R-1 | role + 内容摘要配对，文件领先进缓冲不告警 | 事实 9、FL-10 | 事实 9 已核实且加强为结构性顺序（§2.1 第 1～4 点）；「文件领先是常态」成立且触发面比「快流式」更广。新缺口：超阈值行无法算摘要（PR-01） |
| R-2 | 快照接受条件三元比较 instance / n / watermark | 事实 7、FL-23 | 事实 7 已核实；FL-23 推翻（taiji 自有代码无标签调用点 0 处）——三元比较仍然需要，但触发来源只剩第三方扩展与未来代码，F-C5 断链用例的构造方式要改。`navigateTree` 在 `isStreaming` 时抛错（`agent-session.js:3162-3164`），路径变更不会发生在流式中 |
| R-3 | 保留 `turn_complete` 记录与现行 `turnInFlight` 派生 | ADR-0201、FL-31 | 已核实，原文见下。「唯一输入」措辞不准确：ADR-0201 ④ 写「折叠门只吃 `turnInFlight`」，但同条 ② 给 compacting 开了例外，`useTurnInFlight` 对 `compacting` 补读 `chatStore.sessionPhase(sid).turn`（`useSessionActive.ts:81-85`）。结论（不改源）仍成立 |
| R-4 | `session.subscribe` 的 `entries` 直接读文件 | 事实 4 | 事实 4 已核实（序号 = 文件行号，只增不改） |
| R-5 | 同拍配对成功时 `entry` 替换为文件 entry | 不变量 5、FL-06 | 已核实：`applyEntry` 是 live 与 reload 的唯一喂入入口（`apply-entry.ts:811`、`:827`）；runtime 合成 entry 与文件 entry 字段不同（entry id / timestamp 由 pi 分配） |
| R-6 | leafId 取数放在同步段之前 | FL-14 | 已核实可达性变化（§2.2 FL-14）：主路径新增 await 间隙。派生两个未写降级：`get_entries{since}` 对未知 `since` 返回 `error`（`rpc-mode.js:507-509` `Entry not found`），文件尾被第三方追加或是坏行时前段失败（PR-04）；await 间隙内 pi 追加的 entry 不在 leafId 回溯链上（PR-03） |
| R-7 | user 消息重载 key 来源 → U1 | FL-21、FL-22 | 已核实：读侧两源都在，恢复 `taiji.client-msg-id` 写入即可（U1 宿主已裁决） |
| R-8 | `finalized-rebuild.ts` 「streaming 保持到回合末尾」规则已删 | FL-19 | 已核实（`:136-140` 注释「规则 2 退役」） |
| R-9 | 新增 `session.snapshot` 推送帧 | 事实 7、FL-23 | 已核实；触发条件（断链 / leafId 不符 / 配对失败）里「leafId ≠ 文件尾」需区分「祖先（良性竞争）」与「旁支（真导航）」（PR-03） |
| R-10 | 行号漂移 | — | 已核实：`event-adapter.ts:1311` / `:1314`、`message-bus.ts:540-541` 与 D1 粘贴一致 |
| R-11 | 保留 leafId 核对 + 尾读断链检测 | FL-23 | 已核实；同 R-2 的触发来源修正 |
| R-12 | 对账表「31 行」vs 32 个数据行 | — | 未核（原运行 `../chat-log/api.md` 第 102～133 行归接口簇对账） |

R-3 要求粘贴的原文：

`packages/core/src/domain/chat/derive-status.ts:54-58`：

```ts
export const TURN_IN_FLIGHT_STATUSES: ReadonlySet<DerivedStatus> = new Set([
  'streaming',
  'waiting',
  'retrying',
])
```

`packages/renderer/src/composables/panel/useSessionActive.ts:69-88`（折叠门实际取值）：

```ts
export function useTurnInFlight(
  sessionId: Ref<string | null>,
  forceWorking: ComputedRef<boolean>,
): ComputedRef<boolean> {
  const { derivedStatus } = useSessionDerivations()
  const chatStore = useChatStore()
  return computed(() => {
    const sid = sessionId.value
    if (!sid) return false
    if (isSubagentVirtualId(sid)) return forceWorking.value
    const status = derivedStatus(sid).value
    if (isTurnInFlightStatus(status)) return true
    if (status === 'compacting') {
      // turn 内压缩：回合仍在生成档 = 回合未落成，保持展开（否则折叠）
      const turn = chatStore.sessionPhase(sid).turn
      return turn === 'dispatching' || turn === 'generating'
    }
    return false
  })
}
```

`turnInFlight` 的写点（`store.ts:342-346` 注释、`:347` `setTurnInFlight`、`:362` `isGenerating`）：置位 = `message.message_start` 记录；复位 = `finalizeSession`（`turn_complete`）/ `message.epoch` 翻转 / 快照整体替换按快照重算（`:687` `snapshotSaysTurnInFlight`）/ `disposeSession`。新设计下：`message_start` 降为提示帧、`turn_complete` 降为提示记录、快照在途段改三态——三者都在，派生链不断。`waiting` 相位读末位 assistant 的末位 toolCall `status === 'running'`（`derive-status.ts:106-110`），来源是在途层与持久层两侧的 toolCall 状态，与日志底座无关。

---

## §3 六条派生规则的前提依赖表

| 规则 | 内容 | 依赖事实 | 核实状态 |
|---|---|---|---|
| 1 快照 | 接受条件三元比较；整体替换；在途层三态 | 事实 4（序号单调、只增不改）；事实 6（`message_update` 只有增量 → 需要「未知」态）；事实 7（无标签导航只改内存 leafId → 需要 `pathVersion`）；事实 8（整文件改写 → 需要重置）；R-6（leafId 前置取数） | 事实 4 / 6 / 7 / 8 已核实。**新增未证明前提**：① `instance` 在 runtime 重启后必变、`n` 每会话单调——都是新字段，无现状可核；② `get_entries{since}` 失败时的降级未写（PR-04）；③ await 间隙内追加的 entry 在 leafId 回溯链之外（PR-03） |
| 2 确认 | `ordinal ≤ W` 或已有 → 幂等；否则 `applyEntry` 入持久层 | 事实 3（作者分配身份与顺序）；事实 4（entry id + 序号）；FL-10（同一 message 对象 → 配对可成立，接口簇）；事实 9（同拍配对常态成功）；`applyEntry` 对全部 entry 类型不抛错 | 事实 3 / 4 / 9 已核实。`applyEntry` 的 `dispatchEntry`（`apply-entry.ts:757-799`）对 `message` 七种角色、`compaction` / `model_change` / `branch_summary` / `custom_message` 有 case，`custom` / `label` / `usage` / `context_edit` 显式 no-op，`default` 对 `thinking_level_change` / `session_info` / 未来类型 no-op——三个采样文件里出现的 13 种 entry 类型全覆盖。**新缺口**：超阈值行的配对依据（PR-01）。另一隐含前提：reducer 是有状态的（`deliveredToolResultIds`、`lastAssistantWithToolCalls`、`lastModel`），「`Map<序号, Message>` 经 `applyEntry` 写入」实际要维护整份 `ChatViewState`，序号是外挂索引——与现状 live 路径一致，不是新前提 |
| 3 message_end 无序号 | 按 key 写待确认层 | 事实 9 | 已核实且收窄：pi 1.0.0 下对持久化角色不可达（§2.1 第 2 点），只剩无文件 / 路径不符 / pi 升级三条残余路径。规则作为防御保留正确；F-C3 / F-C5 的半行用例只能合成 |
| 4 提示帧 | 偏移或 key 幂等；目标已定稿即丢弃 | ADR-0205 / 0206；FL-19；FL-26 | 已核实：交互层机制在场（`delta-batch-coalescer.ts`、`deliveredToolResultIds`）；`finalized-rebuild` 规则 2 已退役 |
| 5 提示记录 | 按自身 key 幂等；`notice` 挂 `afterOrdinal`；`turn_complete` 置在途为假 | 现有 notice / file_changes 记录；U10 一次性语义；R-3 | 记录机制在场（`store.ts:599` / `:601` 调用 `applySnapshotFileChanges` / `applySnapshotNotices`，定义在 `:666` / `:674`）。**新增未证明前提**：`afterOrdinal` 在锚定消息尚未确认（待确认层，无序号）时取什么值——skill 提示行按 clientUuid 锚定 user 消息，notice 产生时 user 行可能还在未配对缓冲（PR-02） |
| 6 显示顺序 | 持久层按序号升序，其后待确认层按到达序，其后在途层按创建序 | 事实 4；事实 9；FL-06 | 已核实。撤回后活跃路径的序号不连续（跳过被撤子树）但单调，排序结论不变 |

**不变量对照（基线 §七 ↔ design.md §8）**：

| 不变量 | 基线表述 | design.md 表述 | 新前提 |
|---|---|---|---|
| 1 唯一 | 持久层每序号至多一条 | 同 | 无 |
| 2 等价 | 「事件 × 快照 × 回放 × 重启」；参照值 = 文件窗口到 W | 加「× 文件领先 × 路径变更」；参照值 = 活跃路径上序号 ≤ W | 「文件领先」已核实为常态；「活跃路径」的计算在性质测试里要确定（`computeActivePathEntries` 在场） |
| 3 旧快照 | `watermark < W` 即丢 | 规则 1 三元比较 | `instance` / `n` 作为坐标的可靠性（新字段） |
| 4 幂等 | 同 | 同 | 无 |
| 5 实时 = 重载 | 回合结束后逐字段相同 | 加 F-R1「确认序列 ≡ 文件行」 | 尾读器的正确性（新代码，靠 F-R1 / F-C5 验） |
| 6 计数 | 各恰好一次 | 同 | 无 |

结论：design.md 没有在不变量本身引入未证明前提；不变量 2 / 3 是收紧。新增前提集中在机制层（§4 的 PR-01～PR-06）。

---

## §4 未核实风险

编号用 `PR-xx`（前提风险），与 design.md 的基线修订编号 `R-1～R-12` 区分。

| 编号 | 风险 | 证据 | 建议 |
|---|---|---|---|
| PR-01 | **超阈值行无法参与摘要配对**。design.md §6 步骤 3 让超阈值行「只登记 `{ordinal, entryId, type}`」，但该行的 `message_end` 仍在待确认队列——没有摘要就配不上；按步骤 4「role / 摘要均不匹配 → 配对失败 → 推送整体快照」，每条含图 toolResult 都会误报一次整体快照。即便强行算摘要，2.95 MB 行 stringify + 哈希 p50 2～3 ms，单侧就越过 2 ms 预算 | §1.4；F1 有 51 条含图行（2.2 % 的 toolResult），F2 有 1 条 | 超阈值行用「role + 序号邻接 + 字节长度」配对，或对 stdout 侧 `message_end` 帧也按同一阈值跳过摘要、只按 role 与队列序配对；design.md 步骤 3 第 4 点需补「配对依据」一句，F-C5 阈值用例加「超阈值 message 行配对成功」断言 |
| PR-02 | `afterOrdinal` 对尚未确认的锚定消息无值可取 | skill 提示行按 clientUuid 锚定 user 消息（api.md 对账表「skill 注入提示行」行）；U1 恢复后 custom 行先于 user 行落盘，notice 产生时 user 行常在未配对缓冲 | 规则 5 补一句：锚定消息无序号时 `afterOrdinal` 取当前 W 并标记「随下一条确认重定位」，或改为按 key 锚定；F-R3 加用例 |
| PR-03 | **leafId 取数与同步尾读之间的 await 间隙**。`leafId` 是 pi 在应答时刻的叶子，同步段在其后；间隙内 pi 追加的 entry 不在「leafId 沿 `parentId` 回溯」链上。按 design.md 第 247 行「pi leafId ≠ 文件尾 entry → 路径重算、`pathVersion.n` 递增」，良性竞争（leafId 是文件尾的祖先）会被当成导航 → 误递增 n、误丢前缀页 | R-6；`handleSessionHistory` 现有 1 处 await、新设计再加 1 处（FL-14） | 比较改为「leafId 是否在文件尾的 `parentId` 祖先链上」：在 → 活跃路径取文件尾链、n 不变；不在 → 真导航、n 递增。`computeActivePathEntries` 只做裁剪，需要新的祖先判定；F-C5 加「快照装配期间 pi 继续追加」用例 |
| PR-04 | `get_entries{since}` 对未知 `since` 返回 `error`（`Entry not found`），快照装配前段失败时无降级 | `rpc-mode.js:507-509`；文件尾被工具命令追加伪造行（design.md 第 273 行自己列的攻击面）或坏行即触发；现行 `trace-sync.ts:164-166` 已有同错误的 fallback 先例（D6-4） | 复用 trace-sync 的 fallback 形态：`Entry not found` → 退回「最后一个 pi 已确认的 entry id」作 since，再失败 → 无 leafId 快照（按文件尾）+ warn |
| PR-05 | 导航后的活跃路径没有现成选窗函数。`pickWindowRange` 的输入是 turn 索引（文件线性序 sidecar），只对活跃路径 = 文件尾成立 | FL-13 | design.md 步骤 B③ 写明导航分支的选窗实现（在 `parentId` 链上现算 turn 分组，或对链上 entry 复用 turn 边界判定函数 `ITurnIndexScanner`）；F-C7 加「导航后加载更早」用例 |
| PR-06 | reattach 窗口内 `get_entries` 的失败处置未写。`runStartupReattach` 与渲染端订阅并行（FL-15），会话在 runtime 视角已注册但 pi 进程未恢复时，步骤 A 的 RPC 失败 | FL-15；现行 `resubscribeAll` 不等 reattach | 快照装配对 `get_entries` 失败统一降级为「非活跃」形态（leaf = 文件尾、在途 = 未知），与 PR-04 合并为同一个降级出口 |
| PR-07 | 快照接受条件「`instance ≠ 本地` → 无条件接受」假设同一消费方同一时刻只连一个 runtime 实例 | 规则 1（推断） | 重叠重启（旧实例未退、新实例已连）时消费方会在两个实例间翻转；概率低，登记不立即做，F-C10 重启用例断言「回复只来自当前实例」 |
| PR-08 | 尾读耗时采样只覆盖文件侧读取与解析，未含：RPC 往返、WS 出站、pi 事件循环繁忙时的排队 | §1.1 | 由 F-N1 的 `session.history` 往返采样与 runtime 内尾读耗时日志（api.md「尾读耗时采样」行）在真机补；本簇数据作为基线下界 |
| PR-09 | FL-29 的「撤回后 `useChat.ts` 刷新」入口路径未核到 | §2.2 FL-29 | 接口簇或后续核对 `packages/core/src/domain/chat/useChat.ts` 的撤回后刷新调用 |
| PR-10 | 真机最大会话 6,355 行，万条量级是合成外推 | §1.2 | 会话增长到万条后复跑 `get-entries-cost.mjs`（脚本已留） |

---

## §5 与接口簇 / 环境簇可能重叠的条目声明

本簇**未核**、留给对应簇的条目：

| 条目 | 留给 | 原因 |
|---|---|---|
| FL-10 静态断言本体（stdout 帧 `message` 与文件行 `message` 的 `JSON.stringify` 同值；faux 一轮探针） | 接口簇 | 派发分工明确；本簇只核了下游时序前提（§2.1）并补了一条支持证据（`toJsonEvent` 对 `message_end` 原样返回） |
| FL-07 `get_entries` 语义细节（`since` 命中 / 未命中的返回形态、`get_tree` 体量）与 U2「导航后才取」的协议侧取舍 | 接口簇 | 本簇只采了内存成本（§1.2）并登记了 `Entry not found` 降级缺口（PR-04） |
| 「按序号取单条 entry 正文」的消费方读取路径 | 接口簇 | design.md / api.md 写「经现有 history 窗口读取路径按 ordinal 取正文」，但现状 `session.history{cursor}` 是 turn 窗口，没有按单条序号取的 RPC；PR-01 的处置依赖这里的结论 |
| FL-30 两壳 `reconcileHistory` 改单对象透传 | 接口簇 | 本簇只记现状四参 |
| R-12 对账表 31 vs 32 行 | 接口簇 | 原运行 `../chat-log/api.md` 对账归接口簇 |
| FL-24 的消费点定稿（`modelSwitch` / `compactionSummary` 两条独立 effect 退役后与 `applyEntry` 产物逐字段一致） | 接口簇 | 本簇列了四帧与消费位置；逐字段等价核对属 reducer 接口 |
| FL-37 verify-taiji runner 契约与 faux 旋钮 | 环境簇 | 命令实测 |
| FL-38 10 个场景改造点 | 环境簇 | 场景源码 |
| FL-39 `render-sampling/` 与基线文件 | 环境簇 | 采样管道 |
| FL-29 的撤回后刷新入口 | 接口簇或后续 | PR-09 |

本簇**顺手核到但不属于本簇结论**的事实（供相邻簇直接采用）：pi `navigateTree` 在 `isStreaming` 时抛错（路径变更不发生在流式中）；pi `entry_appended` 5 处发出点与 `appendLabelChange` / `appendCompaction` 等 0 处发出的对照；runtime `trace-sync.ts` 已有每事件 `get_entries(since)` 与 `Entry not found` fallback 的先例。

---

探针与输出清单（`docs/chat-log-filelog/fact-check.parts/probe-premises/`）：`tail-read-timing.mjs` + `.json`、`get-entries-cost.mjs` + `.json`、`line-size-dist.mjs` + `.json`、`threshold-refine.mjs` + `.json`、`pairing-digest-cost.mjs` + `.json`。全部 `node <脚本> <jsonl 路径>` 直跑，零依赖，只读。
