# 有序日志方案的性能分析与字节流式设计

承接 `chat-dup-rootcause-review.md` 的方案 A（runtime 持有每 session 有序日志）。本文回答：该方案有没有性能问题；思考链/正文这类字节流如何处理；在保证顺序与唯一性的前提下如何同时降低 runtime（后端）、renderer CPU 与 GPU 负担。所有「现状」均标注代码位置；GPU 条目为待测假设，落地前须用 `scripts/render-sampling/`（见 `docs/testing/render-sampling.md`）真机采样验证。

## 0. 结论先行

1. **有序日志本身零额外成本，前提是日志只记「事实记录」（start / checkpoint / end 全量体），绝不逐 token 记 delta。** 顺序由 seq 承载、唯一性由 key 承载，delta 通道因此可以自由批处理、合并、丢弃——因为任何 checkpoint 都带全量态，丢弃只会影响「瞬态显示」，不影响收敛（Kafka compacted topic + consumer offset 的同构）。
2. **现状的真实热点不在 runtime，在 renderer 的「每条 delta 一次响应式触发」**，且思考链 delta 占 44%（26,577 / 61,533）却几乎无可见输出。
3. 字节流用 **(key, contentIndex, offset)** 三元组做幂等：delta 携带 `from` 偏移，`from === block.len` 才应用，否则丢弃并等 checkpoint——比 seq 比较更便宜，且天然支持「合并排队中的同块 delta」（conflation）。
4. 所有节拍都是**事件驱动**（pipe 分块 / WS 消息到达 / rAF 帧时钟 / ack 驱动的合并），不引入任何定时器（符合 ADR-0190 禁令；rAF 是渲染帧时钟，非判死定时器，项目已用）。

## 1. 现状：一个 token 的旅程与成本

| 环节 | 现状 | 每条 delta 成本 | 证据 |
|---|---|---|---|
| pi → runtime | pi 每 token 发 **2 个事件**：`text_delta` 与包着同一 delta 的 `message_update{assistantMessageEvent}` | 2 次 JSON 行解析 | tee 计数：message_update 61,533 ≈ text_delta 32,818 + thinking_delta 26,577 + toolcall_delta |
| runtime tee | WriteStream 缓冲写（`flags:'a'`） | 低 | `infra/logger.ts:11` |
| runtime → renderer | event-adapter 翻译 → bus.publish（分配 seq）→ 每条 delta 一个 WS 帧 | 序列化 + WS 分帧 | — |
| renderer 入口 | seqGate → dispatchSession → reducer | 小 | `coordination/route-inbound.ts` |
| reducer | 复制 `thinking[]` → `{...last, content: last.content + delta}`（V8 cons string）→ `{...m}` → 整分区数组替换 → shallowRef 触发 | **每条 delta 4 次对象分配 + 数组复制 + 全分区响应式触发** | `effects/registry.ts:593-604`、`mutations.ts:30-37` |
| 渲染 | markdown rAF 尾节流（一帧多次变化只渲末次）✓；shiki 在 worker ✓；增量 markdown 只重渲尾块 ✓ | 每帧 O(尾块) | `useMarkdownStreaming.ts:10,146-155` |
| 思考链 UI | 流式期间 = 一行折叠卡 + 活动 chip（思考中 · N 秒） | **每条 delta 付全价，零可见输出** | `50294d5c5` tape-think |

整会话（3.5h）约 12 万 pi 事件；按最坏分钟 2～3k 事件估，reducer 的响应式触发链是 CPU 主热点，而非 I/O。

## 2. 双通道设计：事实记录 vs 增量提示

| | 事实记录（进日志） | 增量提示（不进日志） |
|---|---|---|
| 内容 | `message_start`、`checkpoint`（块全量体）、`message_end`（权威全量体 + usage）、toolResult、custom、模型切换、compaction、epoch | `delta {key, contentIndex, from, text}`、`thinking_progress {bytes, chars}` |
| 顺序 | seq 单调 | 携带产生时的 seq，仅用于诊断；幂等靠 offset |
| 唯一性 | key（runtime 分配：消息 `a-uuid` / `clientUuid`；块 = `(key, contentIndex)`；工具 = pi `toolCallId`） | 同左 |
| 可否丢 | 否 | **可丢可合并**：`from ≠ block.len` 丢弃，等下一 checkpoint / `message_end` |
| 存储 | 内存 O(消息数×块数)，不落盘（落盘仍是 pi 文件） | 零（ring 只存事实记录；delta 经发送队列即弃） |

快照（切回/重连/gap）= 事实记录前缀折叠 + 水位 W + **W 时刻在飞块的全量体**（runtime 手里有：pi `message_update` 本就是全量累积消息）。消费方规则：`投影 ≡ 快照 ⊕ 本地 seq > W 的事实记录 ⊕ 增量提示`。提示丢多少都不影响收敛。

## 3. 字节流（思考链 / 正文）处理

### 3.1 思考链：推进度，拉正文，末尾权威推送
- `thinking_start {key, contentIndex}` → 建块（折叠行）。
- 流式期间只发 `thinking_progress {bytes, chars, elapsedTick}`，**随 pipe 批次捎带**（不额外起帧）；runtime 内存持有全文。
- 用户点开活动 chip → renderer 发 `body.subscribe {key, contentIndex}` → runtime 先发 `body.snapshot {from:0, text}` 再续发该块 delta；点开是低频事件。
- `thinking_end {key, contentIndex, text}` = 事实记录，权威全量体。
- 效果：本会话 26,577 条思考 delta → 数百条进度帧；reducer 对思考链的响应式触发从每 token 一次降到每批一次。
- 与 ADR-0097「拉为主、推补充」同构：进度是提示，正文按需拉，终态是事实。

### 3.2 正文：批 + 偏移 + 分块链表
- 批：runtime 每个 event-loop 拍把 stdout 已可读的全部行合成一个 WS 帧 `batch{lo..hi, records[]}`；renderer 一次 reducer 拍应用整批，**一次响应式触发**。无定时器——批大小由 pipe 分块决定（快模型一拍几十条，慢模型一拍一条，自然自适应）。被删的旧合帧层是时间窗口型且结构性零命中（`useChat.ts:157` 注释），本方案是拍型，性质不同；seq 设计保证批 = 连续区间，水位跳到 hi。
- 偏移幂等：delta `{from, text}`，`from === block.len` 才追加；不等则丢。gap 由既有 seq-gap 回拉（返回快照到 W，W 之后在飞块有全量体）兜住，无需逐条补 delta。
- 分块链表：renderer 块内容存 `chunks: string[]`，渲染拍 `join` 一次（O(n)/帧，是渲染下限），避免每 delta `a + b` 生成 cons string 后被每帧读取反复 flatten（O(n²) 风险）。
- 增量 markdown / shiki worker 保持现状；shiki 只对已闭合 fence 或按帧拍高亮，不对进行中 fence 逐 token 高亮。

### 3.3 背压与合并（conflation）
- renderer 每应用一批回 `ack {W}`（捎带在下一次 RPC 或极小帧）。
- runtime 看到消费方滞后（发送队列里同块有 ≥2 条未发 delta）即合并为一条 `{from, text: concat}`——latest-wins 安全，因为 offset + checkpoint 保证收敛。由 ack 驱动，无定时器。

## 4. 后端（runtime）减负
1. 只消费 `*_delta`，忽略包着同一 delta 的 `message_update`（pi 每事件双发）→ JSON 解析减半。需核对 event-adapter 当前消费哪一个。
2. 逐 delta 派生（工具参数摘要、usage 累计等）推迟到 `message_end` / `turn_end`（已是 usage 提取点，`event-adapter.ts:497`）。
3. tee 只记事实记录 + 每 N 条 delta 一条采样行（会话 18MB → 百 KB 级），保留 debug 开关全量。
4. 日志 O(消息数) 常驻；快照切 W 时在飞全量体是唯一 O(字节) 项，本就需要。

## 5. 前端 CPU 减负
1. 响应式触发从每 delta 一次 → 每批一次（§3.2）。
2. 思考链流式期间不进 markdown 管线（§3.1），只在点开时渲染。
3. 分区更新按块写：`block.chunks.push` + 块级 `triggerRef`，不再 `{...m}` + 整数组替换；`v-memo` deps 已按块 ref 指纹（`use-turn-trace.ts unitMemoDeps`），改动与之契合。
4. 现有范式保持：virtua 虚拟滚动、rAF 尾节流、shiki worker、增量 markdown。

## 6. GPU 减负（待真机采样验证）
1. 流式文本所在容器不得带 `mask-image` / `filter` / 动画中的 `transform`：这些把它变成独立合成层，内容每帧变化即整层重绘。过程卡窗口的两侧渐隐用 `mask-image`（`AggregateTape.vue` `.agg-tape-win.is-over-*`）——改为绝对定位的渐变覆盖层（独立层、不随内容重绘）。
2. 连续动画只允许 `transform` / `opacity`（合成器-only）：running sweep、呼吸行首、`animate-blink` 光标核对；离开视口用 IntersectionObserver 暂停（`animation-play-state: paused`），不让屏外动画常驻合成器。
3. 已挂载但屏外的 turn 用 `content-visibility: auto` + `contain-intrinsic-size`：跳过布局与绘制；virtua 只卸载远端项，视口带附近的项仍被布局。
4. 悬停卡 / 抽屉禁用 `backdrop-filter` 靠近流式区。
5. 尾块重排范围约束：流式段落不与长思考链同容器（思考链已折叠，天然满足）。

## 7. 顺序与唯一性为何不受影响
- 批处理只改传输编码（一帧多记录），消费方按 seq 区间整体应用，水位跳到 hi。
- 合并/丢弃只作用于「增量提示」；事实记录全量，快照含在飞全量体。
- 思考链按需订阅只改「谁收到提示」，`thinking_end` 仍是权威记录。
- 性质测试规格不变：随机「帧 × 任意 W 重同步 × 环回放 × epoch 翻转 × 批/合并/丢提示」序列，断言 `投影 ≡ fold(log[0..S])`——批与丢弃只是往随机序列里多加两类操作。

## 8. 需要核实的点
- event-adapter 当前消费 `text_delta` 还是 `message_update`（决定能否减半解析）。
- 思考链 delta 是否还有其他消费方（`subagents:log`、cache-probe、smart-context 的指纹采集）依赖逐条 delta——若有，它们应改读 runtime 内存全文或 `thinking_end`。
- 真机基线：用 `scripts/render-sampling/` 在 GLM-5.4 max 长思考会话上采 CPU/GPU，作为改造前后对照；GPU 条目在采样前一律视为假设。
