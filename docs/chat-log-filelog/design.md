# 设计文档（四件事，一件不多）

> 现行 pi = 1.8.0（依据 docs/pi-semantics.json：109 条语义登记全部 verifiedWith 1.8.0，锚点为 node_modules 实装亲读）。本文 pi dist 行号锚点已按 1.8.0 复核更新（[i3]）；后续 pi 升级按符号名 + pi-semantics 条目（PS-xx）复核，不按旧行号。
>
> 运行 `chat-log-filelog`。需求输入 = `sources.md`（唯一）；方向基线 = `baseline/filelog-first-principles.md`（下称「基线」）；被替换方案 = `../chat-log/design.md` 与 `../chat-log/api.md`（原运行，下称「原运行」）。本文引用行号时，标「亲核」= D1 本次读过该行；标「待 D2」= 引自基线或原运行文档、D1 未读该行。D2 三簇核实结论与处置见 `fact-check.md`（正典，证据正文在 `fact-check.parts/`）；本文按其修订，逐条见文末「修订记录」。

## 背景与目标

问题：对话流在一次重新同步（切回会话 / 断线重连 / runtime 重启 / 撤回后刷新）之后出现整段重放与轮头计数翻倍（事故 `01a22231`，签名 `2×4133+338=8604`）。近因是快照与实时消息来自两条没有共同坐标的来源，只能靠状态猜「这条落盘了没有」。现行分支把日志放进 runtime 进程，方向对、落点错：runtime 不是这些事实的作者，只好「读文件做种子、听事件做追加」，于是自己成了一份必须与 pi 保持一致的副本。两轮对抗评审判定整体设计不通过，登记 P1×6 / P2×11，其中架构类缺陷全部落在这份副本的衔接处（种子时点、纪元翻转、水位复位、身份绑定、快照抹掉不在日志里的内容）。
给谁用：所有看到对话流的用户（桌面壳、移动壳、btw 线）。
为什么现在做：用户 2026-12-01 批准「文件即日志」方向（`sources.md` 裁决记录第 5 行），指令把 dev-0.13.8 并入本分支（合并提交 `61d36addd`）后重走 tree-plant 设计；现行分支 `packages/runtime/src/services/session-log/` 废弃重做，交互层（delta 拍批 / 偏移幂等 / 思考链按需拉取 / client.ack 合并 / GPU 减负）与验收资产原样复用。

| 编号 | 目标 | 来源原句（逐字） | 限定词落点 | case/落点 | 验收锚 |
|---|---|---|---|---|---|
| G1 | 任意重新同步后对话流不重复、不丢在飞消息；token / 思考 / 工具计数恰好一次 | 「看看截图里面，是 #01a22231-d95f-761c-9fd3-248b30b31dd7 这个会话，为什么里面有重复的两段消息 text ？这个问题你看看之前的commit，应该修复过好几次了，但是还是没有彻底解决。详细分析下原因。」；pi 会话 turn 4「立刻会有效，并且是确定性有效」（实质由本行「任意重新同步后…恰好一次」与 G7 的变异检查承接） | 机制：「彻底解决」= 消费方只有一个接纳入口、只比较一个坐标（序号），不存在合并规则；三个事故复现固定为文件 fixture + 性质测试 + 真机切回 / 重连 | F-T1, F-T2, F-C1, F-C2, F-C3, F-C4 | 基线 §七 不变量 1～6；`../chat-log/adversarial-review-k3.md` §3（8604 签名、`ABC→ABCABC`）；`../chat-log/rootcause-review.md` §5 |
| G2 | 唯一有序日志由事实的作者持有：pi 会话文件即日志，runtime 不保存日志副本 | 「要求从根源上进行修复，不考虑预算，有无限 token，可以允许进行重构，甚至全部推翻进行重写，力求整体架构上要解决这个问题。」；「可以，你这个方案是正确的。将 dev 合并到会话分支，然后继续走 tree-plant 进行设计」 | 机制：runtime 只保存读游标、待确认、键别名、在途状态、提示记录；runtime 内存态有界读缓冲（recentLines 64 行、fileSnapshotCache 单槽）与文件行派生索引 fileIndex（id 级、无正文，规模 O(文件行数)）及读游标 / 待确认队列属读状态，非日志副本；不落盘。`session-log/` 日志核心删除（`InflightTracker` 与 delta 模式配置两个交互层居民先迁出，见「树形拆分」）；无种子、无纪元、无身份绑定 | F-S1, F-C5, F-R1 | 基线 §四 推论与 §六 三层模型；`sources.md` 裁决记录 2026-12-01 第 1 行 |
| G3 | 一条不变量收住全部交错，不靠逐场景规则 | 「为什么不穷举所有可能的情况，难道没有一种可以收口统一所有场景的方案吗？这种有序+消息唯一性的方案，在计算机软件中比比皆是吧」 | 机制：派生视图 ≡ 文件活跃路径前缀（到水位 W）∪ 序号大于 W 的确认 ∪ 待确认层 ∪ 在途层；派生规则只有六条，没有第七条 | F-C4, F-M1 | 基线 §6.4（六条规则）、§七 不变量 2 |
| G4 | 字节流下在保证顺序与唯一性的前提下优化前后端性能，思考链按字节流处理 | 「不急，继续分析，这种方案有没有性能问题，面对字节流式信息如何处理，比如思考链，有没有办法在保证顺序和唯一性的前提下，优化前后端性能」 | 机制（复用已交付交互层）：delta 拍批 + 偏移幂等 + 思考链按需拉取 + ack 合并；本设计只换底座，不另起第二套 | F-P1, F-P2, F-P4, F-K1 | `../chat-log/streaming-perf-design.md` §0～§3、§7；ADR-0205 / ADR-0206；基线采样文件 `../chat-log/baseline/perf-before.json` |
| G5 | 同时降低 CPU 与 GPU 负担 | 「同时降低 cpu 和 gpu 负担」 | 机制：GPU 四条与采样管道复用；CPU 新增一项预算——每拍尾读（一次 stat + 增量读）p99 小于 2 ms，超过字节阈值的行只登记序号不读正文 | F-P1, F-G1, F-N1 | 基线 §十一 验收标准 5；GPU 基线截图 `../chat-log/baseline/gpu-before-dom.json` |
| G6 | 对话流能显示的一切内容都纳入，逐类登记、可机器检查 | 「理论上所有对话流会显示的内容，都要纳入」 | 机制：以原运行「对话流可显示内容对账表」为枚举基线（`../chat-log/api.md` 第 102～133 行，32 个数据行），每行改归到新载体（持久层 / 在途段 / 提示记录 / 状态主题 / UI 本地态），机检 | F-R2, F-R3 | `../chat-log/api.md` 对账表；`packages/ui/src/features/chat/ChatView.vue` kind 全集（D2 三簇均未覆盖，归 filelog-retire 枝 F-R2 机检落地时核对） |
| G7 | 修复必须可证伪：删掉规则即红，变异必被杀 | 「你如何保证你的这次一定是真的修复了根因？派 k3.1-pro subagent 对你的分析进行对抗式审查。」 | 机制：六条规则各配语义变异体；三个事故复现固定为文件 fixture；WITNESS 形态在绿 case 内禁止 | F-M1, F-C1, F-C2, F-C3 | 基线 §十一 验收标准 1、6；`baseline/delivery-adversarial-review.md` P1-2、P1-6 |
| G8 | 零定时器；尾读由 pi 事件触发，不轮询、不监视文件 | 「所有节拍都是**事件驱动**（pipe 分块 / WS 消息到达 / rAF 帧时钟 / ack 驱动的合并），不引入任何定时器（符合 ADR-0190 禁令；rAF 是渲染帧时钟，非判死定时器，项目已用）。」（已批准的性能设计 `../chat-log/streaming-perf-design.md` 第 10 行，亲核；`sources.md` 裁决记录 2026-11-29 第 3 行「零定时器（ADR-0190 禁令；批节拍由 pipe 分块驱动）」） | 机制：尾读挂在 pi 事件拍上（事件边沿触发的确认读）；改动范围由 `git diff --name-only` 推导后静态扫描零命中 | F-S1 | AGENTS.md:85； AGENTS.md:87；`sources.md` 裁决记录 2026-12-01 第 1 行第 ③ 项 |
| G9 | pi 文件零新增字段；pi 源码与二进制不修改 | 「可以，你这个方案是正确的。」（批准基线；其附属裁决②「放弃向 pi 文件写 `taijiMsgId`」一并生效，`sources.md` 裁决记录 2026-12-01 第 1 行） | 机制：identity-bind 写入侧退役；身份 = 文件行位置（序号）+ entry id，两者都由 pi 分配 | F-S1, F-I1 | AGENTS.md:50； docs/chat-log-filelog/sources.md；`sources.md` 裁决记录 2026-12-01 第 1 行第 ② 项 |
| G10 | 走 tree-plant full 流程，基线 = dev-0.13.8 并入本分支的合并提交 | 「将 dev 合并到会话分支，然后继续走 tree-plant 进行设计」 | 机制：本目录四文档 + 运行配置 `.tree-plant/chat-log-filelog.json`；范围核对基线 = 合并提交 `61d36addd` | F-T1、F-T2、F-R1、F-R2、F-R3 | `sources.md` 裁决记录 2026-12-01 第 1 行第 ④ 项 |
| G11 | 测试判定不因环境噪声产生误判：不产生假红 / 假绿，计时类阈值在声明的负载条件下判定 | 「环境噪声不应该影响测试，测试应该是稳定可以复现的，不应该和环境有关。这就说明测试有问题。」（本会话 T031，2026-12-03） | 机制（test-quality 判据 + D-35）：多轮采样取轮间中位数消抖；事实等待替代固定等待；页面重载按「中断 → 重试一次 → 仍败判红」；计时类绝对阈值带负载成立条件——越线且采样窗口两端 5 分钟平均负载 < 逻辑核数才判红，越线但负载不成立记 uncovered（verdict degraded，fail-closed，不产生假绿）；绝对计时的负载无关性需独占 runner，登记为环境条件而非产品行为 | F-N1, F-T1, F-R3 | 用户 T031 原话；`.run/tree-plant/chat-log-filelog/exec/test-quality-env-report.md`；design.md D-35 |

来源列引文为原话摘录：`$tree-plant` 技能链接地址与换行按仓库书写规范转写为技能名（G2 / G10），用词未改；G11 引用本会话 T031 原话。

### 适用性表

| 问 | 答 | 证据 |
|---|---|---|
| ① 交付物有没有破坏性操作（删除、覆盖、提交调用方既有的对象）？ | 有 | 删除生产代码：`packages/runtime/src/services/session-log/` 的日志核心（`session-log.ts` 657 行、`session-log-seeder.ts` 193 行等，亲核 `wc -l`）——拆解退役：`InflightTracker` 定义在 `session-log.ts` 第 172 行 内、`chatLogConfig` 被 packages/runtime/src/services/message-bus/delta-batch-bus.ts:12 值引用，两者先迁出（落点见「树形拆分」）再删日志核心；`extensions/taiji/host-internals/src/identity-bind.ts`（127 行，亲核）；重写 packages/core/src/domain/chat/store.ts:537（`applySnapshotTo`）承载的快照五规则与 `applyRecord`（`:716-778`）承载的记录门控（`applyRecordAt` `:781-785` 只是单条应用：派发 + 登记 + 推进，不改）；改写 `docs/constraints.json` 的 C-state-21 / C-state-23 / C-state-24 / C-data-30（亲核条目在场） |
| ② 有没有并发或共享状态？ | 有 | runtime per-session 读游标与键别名表被多个 WS 连接共享；pi 进程同步追加文件与 runtime 尾读并发（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:842 `appendFileSync`【pi@1.8.0 复核，[i3]】，亲核）；`runStartupReattach` 与渲染端订阅并行（见 packages/runtime/src/index.ts:1896，亲核）；两个快照请求并发时 reply 可能乱序（`handleSessionHistory` 为 async：packages/runtime/src/transport/session-message-handler.ts:838，亲核） |
| ③ 有没有不可信输入或外部进程输出？ | 有 | pi 子进程 stdout 事件（见 packages/runtime/src/infra/pi/event-adapter.ts:1211 起 `handleMessageStart`，亲核）；pi 会话文件内容（第三方扩展可追加 custom entry；被委托执行的命令可改写文件）；`notice.append` RPC 的客户端输入（见 packages/runtime/src/transport/session-message-handler.ts:281，亲核）；renderer 内存可被 CDP 改写 |

流程装配：①②③ 全有 → full 流程。风险方向：①删除面大（整模块删除 + 约束改写）；②文件读写并发与快照乱序；③文件被改写与伪造行注入。修剪阶段九份清单始终执行，适用性由攻击者读过代码后回报。

### 用户可见结果清单

| 可见结果 | 形态 | case/人工验收点 |
|---|---|---|
| 回合进行中切到别的 session 再切回，正文与过程卡不重放、不丢在飞消息 | 界面 | F-T1 |
| WS 重连 / runtime 重启后对话流不重复、`isGenerating` 正确 | 界面 | F-T2 |
| 撤回消息后刷新的对话流无重复、撤回点之后消失 | 界面 | F-S3 |
| 轮头「已生成 N tokens · 思考 ×n · 工具 ×m」计数恰好一次（事故值 8604 → 4471） | 界面 | F-T1, F-C1 |
| 同一气泡内正文不重复（`ABCABC` → `ABC`） | 界面 | F-C2 |
| 切回后消息的 key 不变，回合展开态与滚动位置不丢（同一次 runtime 生命周期内） | 界面 | F-I1 |
| runtime 重启后回合展开态与滚动位置重置（key 退回 entry id，与现状一致） | 界面 | 人工验收点：重启 runtime 后切回长会话，确认此前展开的回合回到折叠态、对话流内容完整无重复 |
| 流式中思考链只显示折叠卡 + 进度 chip；点开后出现正文；结束后折叠卡含全文 | 界面 | F-P4 |
| 正文流式逐帧可见（批处理下可跳字，不卡顿、不回退、不闪） | 界面 | F-P1；人工验收点：对照 `../chat-log/baseline/perf-before.json` 与枝内 `perf-after.json` 的采样截图与录屏，确认无视觉回退 |
| 切回 / 重连首屏延迟不劣于改造前 | 性能 | F-N1 | 基线文件 `baseline/resync-before.json` 说明见 acceptance F-N1 行 |
| 过程卡窗口两侧渐隐视觉不变 | 界面 | F-G1；人工验收点：对照 `../chat-log/baseline/gpu-before-dom.json` 的截图基线逐像素核对渐隐区域 |
| 错误回合：错误以 assistant 消息呈现、`isGenerating` 复位 | 界面 | F-C6 |
| Trace 视图 / 撤回 / fork 对 live 消息仍可用（确认帧回填 `piEntryId`） | 界面 | F-I1, F-S3 |
| 模型切换行、压缩提示行、后台压缩、`_recordSelection` 的切换行在切回后不再消失 | 界面 | F-R1 |
| taiji 自产提示行（停止 / 截断 / stream_warn / 崩溃恢复横幅 / skill 注入 / fork 反馈）切回与重连后仍在、不重复 | 界面 | F-R3, F-T2 |
| 失效 skill 提示行在 DOM 内联位置可断（不带 `<taiji-skill/>` 标记的 prompt 走 `skill_missing` 分支） | 界面 | F-R3 |
| bash 执行行 / 变更集卡 / 完成通知折叠行 / 交接指令行 / 子代理定向气泡在重同步后与文件重放一致 | 界面 | F-R1, F-R3 |
| mobile 壳动作通知行断线重连后仍在、不重复 | 界面（移动壳） | 人工验收点：移动壳断线重连后动作通知行仍在且条数不变（本期无移动壳真机 case，记录侧由 F-R3 覆盖） |
| 重同步入口诊断记录（callsite、水位、路径版本、计数，不记正文） | 命令输出（runtime 日志） | F-S4 |
| 尾读耗时采样行（每拍 stat + 读耗时，p99） | 命令输出（runtime 日志） | F-N1 |

采样行口径（F-N1 断言的判据）：采样行只记实际执行了文件侧工作的拍——初始化未成立 / 会话文件未建 / stat 失败的零工作拍不落行（这些拍带着 pending 的身份核对旗标快照却没做任何读，落行会把「空闲事件拍 `identityRequested=false`」不变量污染成红，[PRUNE6-2-GUARD]）；旗标本身延迟语义保留，首个可核对的拍消费它（`identityRequested=true` 且 bytes>0 的采样行即该拍）。超阈值行的增量拍走骨架快路径，只解码锚定窗（行首 512 字符 / custom 行尾 2048 字符），不做整行 toString——512KB 行全文解码在 GC 压力下可达数十毫秒，会打穿事件拍 p99 < 2ms 预算（[PRUNE6-3-GUARD]）；超阈值行正文按需解析仍走 B6-2 的窗口重读（design.md §D-29），本路径零正文副本。

### 方案对比

| 候选方案 | 核心机制 | 保护范围来源 | 取舍 |
|---|---|---|---|
| 甲、现行分支：runtime 内存日志 + core 派生（被替换方案，`../chat-log/design.md`） | runtime 翻译 pi 事件成记录帧，追加进 per-session 内存日志；文件只做冷启动种子；快照从日志折叠；靠种子 / 纪元 / 水位 / 锚 / 身份绑定把副本与文件对齐 | 日志本体 = runtime 进程内存（工具自有，实验命令改写不到）；种子来源 = pi 会话文件（唯一写方 pi，docs/chat-log/upstream-facts.md 已核实行号； AGENTS.md:50 禁改约束）——不可改写；但副本与文件的衔接点可被任何交错改写语义（评审 P1-1 已实证） | 不选。副本不是作者，26 条架构类缺陷全部产生在衔接处；用户 2026-12-01 裁决废弃重做 |
| 乙、pi 进程为权威日志源，经 RPC 提供快照与增量 | pi 在 `_appendEntry` 统一发 `entry_appended` 并带下标 | pi 进程内存——不可改写 | 理论最干净，但需要改 pi：AGENTS.md:50 明令禁止（亲核）；taiji 运行的是上游编译二进制，改 dist 不生效。仅作参照，不选 |
| 丙、**文件即日志 + runtime 游标与尾读 + core 前缀派生**（推荐） | pi 会话文件 = 唯一有序日志；runtime 在每个 pi 事件拍从游标续读新增完整行，得到 {序号, entry id, entry} 的确认；快照 = 读文件到末尾 + 当时的在途 / 待确认 / 提示记录；core 派生 = 文件活跃路径前缀（到 W）∪ 序号大于 W 的确认 ∪ 待确认层 ∪ 在途层 | 日志本体 = pi 会话文件（pi 同步追加，`../chat-log/upstream-facts.md` 已核实行号； AGENTS.md:50 禁改约束）。**可改写**：被委托执行的命令（bash 工具）与并发进程都能写这个文件——保护不靠「改不到」，靠检测：长度缩小 / 首行指纹变化 / `parentId` 断链 → 游标重置、`pathVersion` 递增、整体快照（F-C5 ⑤）。runtime 自身对文件零写点（F-S1 静态扫描）。读游标 = runtime 进程内存（工具自有）——不可改写 | 长期方案。采用。只有一个来源，不需要对齐；代价 = 每拍一次文件 IO（F-N1 预算）、pi 落盘顺序成为依赖（登记进 `docs/pi-semantics.json` + 版本门禁） |
| 丁、core 单一事件仓库（renderer 内存） | runtime 只转发帧与文件快照；core 自己把首入快照与在途帧折叠成日志并维护水位 | renderer 内存——实验命令可经 CDP 改写（可改写） | 不选。首入仍要拼两个来源，mid-turn 双计根因原样保留；桌面、移动壳、btw 线各持一份；renderer 无文件访问权，序号仍只能由 runtime 读出 |
| 戊、双日志补身份（B 族） | 身份注册表 + 幂等 upsert，保留文件基线与 live 分区两套 | 文件 + renderer 内存两套（可改写） | 不选。用户已否决（`sources.md` 裁决记录 2026-11-28 第 2 行）：本质仍是维护两条日志的一致性 |

#### 层归属取舍（同类职责的候选落点逐层比较）

| 职责 | 候选落点逐层比较 | 选定 | 理由 |
|---|---|---|---|
| 日志读游标与确认匹配 | ① runtime 尾读器：pi 事件与文件都只有 runtime 能直接触达；② core（renderer）：无文件访问权，序号仍需 runtime 读出再转发，多一跳且多一份状态；③ pi 扩展（host-internals）：能读文件但拿不到 runtime 分配的 live key，配对要在两个进程间做 | ① runtime | 读游标必须与「分配 live key 的那一拍」在同一进程同一同步段，才能做 role + 摘要配对；core 与扩展都缺一侧信息 |
| 活跃路径核对 | ① runtime 快照装配：`get_entries{since: 尾 entry id}` 取 leafId + 尾读 `parentId` 断链检测；② core：拿不到 leafId；③ host-internals 钩 `session_tree` 事件转发：扩展到 runtime 只有 stdout 与文件两条通道，转发要么写 custom entry（写 pi 文件）要么新增帧族；④ 改 pi 导航时发公开事件：禁改 | ① runtime | 事实 7：无标签导航只改 pi 内存 leafId。D2 核实（接口簇 V-09 / V-10 / V-08）：pi RPC 无导航命令（见 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:300-560 区域锚，命令清单无 navigate【pi@1.8.0 复核，[i3]】），导航只经扩展命令上下文 `ctx.navigateTree`，`label` 可选、对所有已装载扩展开放；taiji 代码实际调用仅撤回一处 extensions/taiji/host-internals/src/host-commands.ts:67，带标签 `taiji:revoked`，其余 11 处命中是注释。无标签导航在当前合并树不可达；核对与断链检测维持必做，理由改为防未来新增扩展与第三方扩展（INF-10）；①不写文件、不改 pi |
| 尾读触发点 | ① 每个 pi 事件拍（与 `delta_batch` 同拍）；② 仅 `message_end` / `entry_appended` 时：custom / label / model_change 等静默追加的行没有事件可挂，滞后到下一拍等价于①；③ `fs.watch`：ADR-0122 ② 禁「监视存储模拟实时」；④ 定时轮询：ADR-0190 禁 | ① | ①的节拍由 pi 事件驱动，零定时器；每拍至多一次 stat，无新增字节时读 0 字节 |
| 确认匹配依据 | ① 待确认队列 × 新增行按 role + 内容摘要配对；② 仅按先进先出顺序；③ 仅按 role | ① | 事实 9：文件先于 stdout 写入，pi 领先 runtime 消费时「行先于 message_end 被看到」是常态，②会把这种常态误报为顺序漂移；③在 toolResult 密集回合会错配。①用 pi 写进文件的内容本身做核对，不引入第三份身份 |
| 未配对行（文件领先）的处置 | ① 持有到对应 `message_end` 到达再配对，期间不发帧；② 立即发无 key 确认，`message_end` 到达时再发带序号帧 | ① | ②在两帧之间消费方会同时持有持久层副本与在途副本；①一事实一帧，无重复窗口。持有行在快照 / pi 退出时自然被文件覆盖，不会滞留 |
| 快照通道 | ① 复用 `session.history`，reply 加字段；② 新 RPC | ① | 调用点语义就是「给我当前视图」；两个入口会让两张快照再次可能不同步 |
| 重连回放的来源 | ① `session.subscribe{fromOrdinal}` 直接读文件序号大于 fromOrdinal 的活跃路径 entry；② 保留 ring 存确认 | ① | 文件即日志，ring 对对话事实成为第二份副本；①永不缺口，`gap` 只在路径版本变化时出现 |
| 实时 key 的跨切回稳定 | ① runtime 键别名表（entryId → live key，一次 runtime 生命周期内有效）；② 写 pi 文件字段 `taijiMsgId`（identity-bind，已否决）；③ core 侧按内容猜 | ① | ②违反 G9；③正是事实 3 禁止的消费方猜坐标 |
| 路径变化的信令 | ① 快照携带 `pathVersion{instance, n}` + runtime 主动推送 `session.snapshot`；② 保留 `message.epoch` 记录帧 | ① | 评审 P1-1 的根因是「先到的纪元记录改了本地基线，随后的快照被拒」；①把路径信息放进快照本身，不存在需要先到的独立记录 |
| 回合级在途信号源 | ① 沿用现行 `turn_complete` 记录 + core `turnInFlight` 派生；② 改取 `occupancy` 状态主题（基线 §6.7） | ① | ADR-0201 折叠门以 `turnInFlight` 为唯一输入并要求 waiting / retrying 相位；改源属交互层改动，违反「替换日志底座、保留交互层」前提（修订 R-3） |

#### 推荐方案（丙）详述

##### 1. 模块边界与数据流

```
pi 进程（唯一写者）
  │ ① stdout 事件：message_start / message_update / message_end / tool_execution_* / agent_end / entry_appended …
  │    用途：立即显示 + 触发本拍尾读
  ▼
runtime（不保存日志副本）
  ├─ 翻译层（现有 event-adapter / event-interpreter，职责不变；新增「每拍尾读」调用点）
  ├─ 尾读器（建议新增）：每拍从游标续读新增完整行 → 确认 {序号, entry id, key?, entry}
  ├─ 待确认队列 / 未配对行缓冲（建议新增，均有界）
  ├─ 键别名表（建议新增）：entry id → 实时消息 key，一次 runtime 生命周期内有效
  ├─ 在途状态（现有 InflightTracker 形态，最后一值）：开着的消息块、运行中的工具输出尾窗
  ├─ 提示记录（现有 notice / turn_complete / file_changes / bash_start 记录，append-only）
  ├─ 快照装配（一个函数，三个入口共用）：尾读 → 活跃路径 → 折叠窗口 → 附三段
  └─ transport 出站批与合并（现有，不改）
  ▼ ② WS
core（每会话派生视图）
  ├─ 持久层：Map<序号, Message>，经现有 applyEntry 归约器由文件 entry 得到
  ├─ 待确认层：Map<key, Message>
  ├─ 在途层：正在生成的消息与工具
  ├─ 提示记录层
  └─ W（水位）与 pathVersion
```

##### 2. 坐标与身份（新术语首现定义）

| 概念 | 定义 | 来源 | 跨 runtime 重启 | 跨 pi 重启 |
|---|---|---|---|---|
| 序号（ordinal） | entry 在会话文件中的行位置，从 0 起 | 文件本身 | 不变 | 不变（文件只增不改；整文件改写由日志身份识别，见 §6） |
| entry id | pi 生成的 entry 身份（`appendMessage` 内 `generateId`：node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:868-877 `appendMessage`、`:21-30` `generateId`【pi@1.8.0 复核，[i3]】） | 文件本身 | 不变 | 不变 |
| 实时消息 key | runtime 在 `message_start` 分配的 `a-<uuid>`；user 消息 `u-<clientUuid>`；无标记的工具直发 `m-<uuid>`；工具 = pi `toolCallId` | runtime | assistant 与工具直发退回 entry id；带标记 user = `taiji.client-msg-id` 映射值（U1，映射值自带 `u-` 前缀） | 丢失（assistant）；带标记 user 同左栏 |
| 水位（watermark，W） | 消费方已接纳的文件前缀的最后一个序号 | 快照与确认帧携带 | 不变 | 不变 |
| 路径版本（pathVersion） | `{instance, n}`：instance = runtime 进程实例 id；n = 该会话活跃路径变更计数（撤回 / 断链 / 文件改写时递增） | runtime | instance 必变 | 不变 |
| 日志身份（logIdentity） | 文件首行 `id`（首行是 `type:"session"` 的 header，`id` = 会话 id，不是 entry； node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:718-726 header 构造【pi@1.8.0 复核，[i3]】），用于识别整文件改写（`_rewriteFile` 三处，基线事实 8） | 文件本身 | 不变 | 可能变 |
| 提示记录序号 | 不设：提示记录以 uuid key 幂等，以 `afterOrdinal` 定位 | runtime | 随 runtime 消失（一次性语义，原运行 U10） | 不变 |

总线序号（见 packages/runtime/src/services/message-bus/message-bus.ts:540-541 的 `seqCounter` 自增，亲核）保留给非对话的状态主题、生命周期帧、提示帧与 `client.ack` 的传输簿记；对话事实的规则不读它。提示帧（`delta_batch` / `message_start` / `block_end` / `tool_call_*`）可携带总线 seq，仅供出站合并与 ack 使用；`message.entry_appended` / `message.message_end` / `session.snapshot` 不占总线 seq、不进 ring。

##### 3. 协议消息（要点；字段全集见 `api.md`）

| 消息 | 变化 | 语义 |
|---|---|---|
| `session.history`（复用） | reply 字段变更：`watermark` 改为文件尾序号；新增 `pathVersion`、`leafEntryId`、`windowStartOrdinal`、`pending`；退役 `epoch`、`anchorEntryId` | 快照 = 活跃路径窗口折叠 + 在途 + 待确认 + 提示记录 + 变更集记录。reply 由快照装配的同步段产出并即时回复；leafId 核对在其后的异步段，判定导航时另推 `session.snapshot`（见「快照装配」） |
| `session.subscribe`（复用） | 请求 = `{ sessionId, fromOrdinal?, fromSeq?, reason? }`（`fromOrdinal` = 文件序号回放位；`fromSeq` = ring 传输 seq 回放位，非对话帧缺口判定；`reason` = 重同步诊断）；reply `records` 改 `entries`（序号大于 fromOrdinal 的活跃路径 entry）；退役 `epoch` | 回放直接读文件；`gap` 只在路径版本变化时出现 |
| `session.snapshot`（建议新增，R→C 推送） | 载荷 = `session.history` reply（含 [chat-flow-v2 M3] `lastModel` 基线） | runtime 检测到路径变更 / 文件改写 / 配对失败时主动让消费方整体替换 |
| `message.entry_appended`（建议新增） | `{sessionId, ordinal, entryId, key?, entry?}` | 确认：非消息类行、晚到的待确认行、超阈值行（无 entry）。超阈值行 = 单行字节数大于 `TAIL_READ_INLINE_MAX_BYTES`（256 KB），只带 `{ordinal, entryId, type}` |
| `message.message_end`（扩展） | 原载荷 + `{key, ordinal?, entryId?}`；同拍配对成功时 `entry` 替换为文件 entry；退役 `seq` / `epoch` / `durableKey` | 带 ordinal 时即确认；无 ordinal 时进待确认层。配对成功的超阈值行只带 `{ordinal, entryId}`，不带 `entry`。`model_change` 行确认/重放经 reducer 出行（首个记录只写基线不出行）；基线由快照 `lastModel` 携带（[chat-flow-v2 M3]，pi 落盘不发事件 PS-110） |
| `message.notice`（扩展） | + `afterOrdinal`；退役 `seq` / `epoch` | 提示记录挂载位置；锚定消息尚未确认时 `afterOrdinal` = 当前 W（挂到当前持久层尾部） |
| `message.message_start` / `block_end` / `tool_call_start` / `tool_call_end` / `tool_call_update` / `delta_batch` | 退役 `epoch`；保留传输用 `seq`（仅供 `client.ack` 与出站合并，core 对话规则不读），降为提示帧（可丢） | 只影响瞬态显示；权威体 = 确认的 entry |
| `message.bind` / `message.epoch` | 退役 | 身份不再需要绑定；路径变化由 `pathVersion` 承载 |
| `body.subscribe` / `client.ack` / `notice.append` / `session.logDump` | 前三者沿用；`logDump` 语义改为导出游标与确认序列 | 交互层契约不变（ADR-0205 / ADR-0206）。`notice.append` 两处补齐：reply 带 `sessionId`（对齐「所有 runtime → 前端消息带 `sessionId`」出站约束）；前置 = 会话尾读状态已建立，不满足即拒绝 + 错误 reply（错误码沿用现行 `NOTICE_APPEND_LOG_UNAVAILABLE`：packages/runtime/src/transport/session-message-handler.ts:1334；新设计无日志无纪元，原「日志已建立（epoch > 0）」条件改为此形态） |

##### 4. core 的派生规则（全部规则，共六条）

1. **快照**：接受条件 = `pathVersion.instance ≠ 本地` ∨ `pathVersion.n > 本地` ∨（`n = 本地` ∧ `watermark ≥ 本地 W`）；其余一律拒绝，零状态变化。接受时整体替换持久层、待确认层（服务端已知的部分）、提示记录层，置 W 与 pathVersion，并置 `lastModel`（[chat-flow-v2 M3] 窗口前最近一条 model_change 的生效模型——模型切换行 reducer 基线随快照透传，确认路径出行判据的初始值；缺省 = 窗口前无切换记录）；**本地乐观气泡按身份保留**——待确认层里登记为本地乐观提交（appendUser 按键登记）且未被新快照覆盖的气泡跨快照保留（同 instance 允许 n 递增；instance 变化清空登记），编辑重发/排队气泡不因基线拉取消失；在途层按三态替换——「已知空」清空、「已知有」替换、「未知」（新 runtime 未见过 `message_start`）保留本地；instance 不同或 n 递增时同时丢弃「加载更早」已加载的前缀页。
2. **确认**（`message.entry_appended`，或带序号的 `message.message_end`）：持久层已有该序号 → 不写持久层，但仍按 `key` 移除待确认层与在途层同一条；序号小于已加载窗口起点 → 丢弃并清理同 key 临时层；否则经 `applyEntry` 写入持久层（序号 ≤ W 时属于窗口内回填，不静默丢），按 `key` 移除待确认层与在途层同一条，`W := max(W, ordinal)`。
3. **message_end（无序号）**：按 key 写入待确认层，立即显示定稿内容。
4. **提示帧**（`message_start` / `delta_batch` / `block_end` / `tool_call_start` / `tool_call_end` / `tool_call_update`）：按偏移或 key 幂等更新在途层；内容块提示帧的目标块已进入待确认层或持久层 → 丢弃。工具提示帧按 `toolCallId` 幂等更新（受 `closedTools` 门控——toolResult 确认后闭合），宿主已在待确认层或持久层时照常应用运行态，确认帧到达后以其为权威覆盖。[m2]
5. **提示记录**（`notice` / `turn_complete` / `file_changes` / `bash_start` / `bash_aborted`）：按自身 key 幂等；`notice` 挂载位置 = `afterOrdinal`，锚定消息尚未确认（在待确认层，无序号）时 `afterOrdinal` 取当前 W，即挂到当前持久层尾部（显示顺序兜底，不随之后的确认重定位）；`turn_complete` 置回合在途为假。`changeSetInvalidated` **不是提示记录**——它是 session 级 live-only 失效信号（帧只有 `{sessionId, reason}`，无 hostKey、不落记录、不进快照），core `applyFileLogHint` 直接 `markChangeSetsSuperseded`（会话内非 resolved 变更集卡全推 superseded）；重载后变更集状态由 `file_changes` 记录 + 工作区真值重算（2026-12-08 dmg-r2-2，与 `tail-reader-records.ts` / `store.ts` 实现对齐）。
6. **显示顺序**：持久层按序号升序（已加载前缀页在前），其后待确认层按到达序，其后在途层按创建序。

没有第七条。`mergeBaselineWithLive`、用户文本多重集、尾部保护段、锚点拼接、纪元分支、顺序门控豁免全部不存在（「待缺缓冲」不在本清单：原运行 T-c 已删除：packages/core/src/domain/chat/store-types.ts:51，现行代码无此机制）。

表外转移的处置分三类。窗口外低序号确认 → 丢弃并告警（消费方状态零变化）；窗口内缺失序号（≤ W）→ 按权威 entry 回填，不静默丢（D-27）；文件改写由 runtime `pathVersion` 递增推快照收敛，消费方整体替换。直接丢弃、不报错：待确认层消息收到增量（提示可丢）。不允许发生：对持久层消息**正文**的任何就地修改——工具运行态覆盖是唯一例外（工具提示帧按 `toolCallId` 幂等更新，受 `closedTools` 门控，toolResult 确认帧到达后覆盖收口 [m2]），正文修改只能来自新的快照。

##### 5. 消息的状态机

```
不存在 ─message_start→ 在途 ─message_end(带序号)→ 持久
                        │      └message_end(无序号)→ 待确认 ─确认(带 key)→ 持久
                        └─agent_end 且无 message_end→ 丢弃（提示行由提示记录承担）
任一状态 ─快照到达且被规则 1 接受→ 被快照同层整体替换（在途层「未知」时保留本地）
```

##### 6. runtime 的职责

**尾读器**（建议新增；自带同步切行扫描 `tail-reader-file.ts`，不复用 `TurnIndexStore` 的入口与行解析—— packages/runtime/src/services/session/turn-index-store.ts:146 `ensureFresh`、`:275` 续扫、`:317` 残尾处理，亲核；D2 前提簇：其入口 `ensureFresh` 是 async 且带 sidecar 落盘，尾读要求同步、无落盘）。每个 pi 事件拍执行一次，步骤在同一同步段内完成：

1. 翻译该拍全部 pi 事件；其中的 `message_end` 进待确认队列的只有两类——消息类四 role（user / assistant / toolResult / system）与 `custom_message`，每项记 `{key, role, 内容摘要}`。摘要取值规则按类分两条：
   - 消息类四 role 按 `.message` 取：stdout 侧取 `payload.entry.message`（原始解析态消息体，不取外层 entry；runtime 在 `handleMessageEnd` 出口不改写消息体，接口簇 V-03），文件行取 `.message`。摘要在正常路径恒相等：两者是同一对象在同一同步段内的两次 `JSON.stringify`（见 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:829 发事件、`:831`-`:843` message_end 分支落盘，中间无 await、无改写 `event.message` 的语句【pi@1.8.0 复核，[i3]】；探针实测 assistant / user / toolResult 三种 role 的 message 文本相同，V-01）。
   - `custom_message` 按 `{customType, content}` 两侧分别取值：文件行没有 `message` 字段（`appendCustomMessageEntry` 把 `customType` / `content` / `display` / `details` 复制进另一形状的 entry：node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:988-1002【pi@1.8.0 复核，[i3]】），stdout 侧取 `event.message.customType` / `event.message.content`，文件行取顶层 `customType` / `content`，摘要 = 两字段的稳定哈希（V-02）。
   - 不进待确认队列：`type:"message"` 且 `message.role:"bashExecution"` 的行由 pi 静默追加、不发 `message_end`（见 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3326 `recordBashResult` 构造 `role:"bashExecution"`、`:3346`/`:3374` `appendMessage` 落盘【pi@1.8.0 复核，[i3]】），只经尾读确认直接入持久层。`role:"system"` 行同静默追加面（无 live `message_end` 常态）：尾读器在进入配对前即立即确认，不进未配对缓冲（配对谓词词表 `PendingRole` 仍含 system，供 `message_end{system}` 帧到达时的队列归类）。配对谓词限定「四 role + custom_message」，不按 `type === "message"` 判（INF-04）。
2. `stat` 文件；长度小于游标 → 走「文件改写」处置。否则 `readSync` 读 [游标, 长度)，按换行切出完整行，半行留在游标之前等下一拍。每解析出一行即赋序号 = 尾序号 + 1。
3. 逐行处置：
   - 畸形 JSON → warn，游标停在该行之前（下一拍由下一个 pi 事件重试，无定时器）；同一坏行连续 `MALFORMED_SKIP_STRIKES`（= 2，代码常量）拍未恢复 → 有界跳过：游标越过坏行序号位（该序号不产确认帧）+ warn + 推送 `session.snapshot`，消费方从文件重建——持久坏行不得把尾读永久卡死。
   - `parentId` ≠ 尾 entry id（首行除外）→ 路径变更：`pathVersion.n` 递增，先推送 `session.snapshot` 再继续。判定以「上一行 entry id」为链环，`custom` 行（含 U1 恢复后的 `taiji.client-msg-id` 映射行）是链的一环，下一条消息的 `parentId` 指向它，无需特判（INF-06 c）。
   - 消息类行 → 在待确认队列找首项：四 role 行比对 role 与摘要，`custom_message` 行比对 `customType` 与摘要；命中则配对（`alias[entryId] = key`，该 `message_end` 带 `{ordinal, entryId, entry: 文件 entry}` 转发，出队）；未命中则进未配对行缓冲（文件领先，常态），不发帧不告警。
   - `message.role:"bashExecution"` 行 → 不配对，立即发 `message.entry_appended{ordinal, entryId, entry}`。
   - 非消息类行（custom / custom_message 无 live 对应 / compaction / label / model_change / thinking_level_change / session_info / context_edit / branch_summary / usage）→ 立即发 `message.entry_appended{ordinal, entryId, entry}`。清单口径 = pi `SessionEntry` 全集（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:128，联合 11 种 + 文件首行 `session` header 共 12 种 type）减去消息类行；没有 `bash_execution` 这个 entry 类型，`usage` 在清单内（V-46）。
   - 单行字节数 > `TAIL_READ_INLINE_MAX_BYTES`（= 256 KB，代码常量；前提簇采样：不含图行最大 233 KB 的 compaction，128 / 192 KB 会误伤 compaction / custom / system 行）→ 不进 `JSON.parse`，只登记 `{ordinal, entryId, type}`（`entry` 省略），立即发 `message.entry_appended{ordinal, entryId, type}`。超阈值行免摘要配对（摘要需全文，与不读正文冲突；前提簇采样：2.95 MB 行 stringify + 哈希 p50 2～3 ms，单侧越过 2 ms 预算）：只按 role + 字节数量级与待确认队列头弱匹配，命中则该 `message_end` 带 `{ordinal, entryId}` 转发（无 `entry`）并登记别名；不匹配则不告警、不触发整体快照，队首 `message_end` 按第 5 步无序号转发，由下一次快照整体替换收口（PR-01）。
4. 步骤 3 之后待确认队列非空且未配对行缓冲非空且 role / 摘要均不匹配 → 配对失败：warn + 推送 `session.snapshot`，不猜。超阈值行不计入「不匹配」。
5. 步骤 3 之后待确认队列非空且缓冲为空（行尚未写完或本拍未读到）→ 队首 `message_end` 无序号转发（消费方进待确认层），保留到配对成功。
6. 之后的拍：新入队的 `message_end` 先与未配对行缓冲配对（文件领先态的收口）。

**快照装配**（一个函数，`session.history` / `session.subscribe` / 推送 `session.snapshot` 三个入口共用；两段式——同步段产出快照并回复，异步段只做 leafId 核对）：

- 同步段（无 await；`session.subscribe`「注册到 reply 之间无事件循环轮次」的不变量由此保住，INF-05）：① 尾读 + 配对（同上第 2～6 步）→ 尾序号、别名、在途状态均为最新，W 与 `inflight` / `pending` 在同一同步段切出；② 活跃路径暂按文件尾 entry 沿 `parentId` 回溯，非活跃 session 到此为止（leaf = 文件尾 entry，不发 RPC）；③ 从活跃路径末尾按 `limitTurns` / `maxBytes` 选窗（`readTailFileEntries` 全文件读入 + `selectWindowEntries` 切窗，`tail-reader-snapshot.ts`；文件派生窗口单槽缓存，键含文件身份与查询参数，不走 turn 索引选窗；`cursor` 前缀翻页段仍走 HistoryReader 的 `pickWindowRange`）得 `windowStartOrdinal`；④ 持久层消息 = `replayEntries(窗口内活跃路径 entry)`，`Message.id = alias[entryId] ?? clientUuidMap.get(entryId) ?? entryId`——`clientUuidMap` 是现有 `buildClientUuidMap` 两源合并的映射（见 packages/runtime/src/infra/pi/entry-tree-builder.ts:89-92、`:117-124`），值自带 `u-` 前缀，不再加前缀；这是新增写点（现状只回填 `content`，不改 `Message.id`：packages/runtime/src/infra/pi/entry-tree-builder.ts:219、 packages/core/src/domain/chat/apply-entry-convert.ts:396），配单测锁前缀（V-15）；⑤ 附 `inflight`（三态 + 块全量体 + 工具尾窗）、`pending`、`notices`、`fileChanges`、`{watermark, pathVersion, leafEntryId, windowStartOrdinal}`。reply 即此快照，不等异步段。
- 异步段（仅活跃 session）：`await get_entries{since: 文件尾 entry id}`（尾行是 `session` header 的空会话不传 `since`； node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:514-524【pi@1.8.0 复核，[i3]】：通常返回空数组 + leafId，序列化量与窗口无关，`getEntries()` 的全量过滤复制在万条会话上 p50 0.069 ms / p99 0.153 ms，前提簇采样 p99 < 1 ms）取 `{entries, leafId}` 核对。leafId 与文件尾同在一条 `parentId` 链上（良性竞争：两段之间 pi 继续追加，新行经返回的 `entries` 接在文件尾之后）→ 不动 `pathVersion`，落后行由下一拍尾读补齐；leafId 与文件尾不同链（`entries` 为空而 leafId ≠ 文件尾——pi 的叶子在文件尾之前或旁支；或返回条目的链在中间断开）→ 判导航 → `pathVersion.n` 递增、按 leafId 回溯的活跃路径重新装配并广播 `session.snapshot`，消费方接受时丢弃「加载更早」已加载的前缀页（PR-03）。重新装配不走 `pickWindowRange`（turn 索引是文件线性序，对导航后的链不成立）：窗口在 `parentId` 链上现算 turn 边界，整张快照走整体替换路径；此后「加载更早」按新 `pathVersion` 重新翻页，旧前缀页不再回来（PR-05）。消费方对 reply 与推送的到达次序免疫：推送先到则 reply 的 n 更小被规则 1 拒绝，reply 先到则推送按 n 递增被接受并整体替换，两次序终态相同。
- 降级（单一出口）：`Entry not found`（`since` 指向 pi 不认识的行——被工具命令追加的伪造行或坏行：node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:518-520【pi@1.8.0 复核，[i3]】）→ 退回最后一个 pi 已确认的 entry id 重试一次（复用 packages/runtime/src/services/session/trace-sync.ts:164-166 对同一错误的判定先例）；再失败，或 RPC 本身失败（reattach 窗口内 pi 未恢复）→ 本次不做 leafId 核对，reply 保持同步段快照（按文件尾）+ warn，下一次快照再试（PR-04、PR-06）。

**文件改写识别**：长度小于游标，或快照装配时首行 `id` ≠ 日志身份 → 游标置 0、尾序号置 -1、未配对行缓冲清空、`pathVersion.n` 递增、全量重读后推送 `session.snapshot`。三处整文件改写都发生在打开或 fork 时（基线事实 8），不在流式过程中。当前检测面 = 三种形态（长度缩小 / 首行 `id` ≠ 日志身份 / `parentId` 断链）；**等长就地改写与整文件放大改写不在事件拍检测范围（登记记号 card-03/A3-3、card-03/A3-4，见「显式不做」表）；出口 = 下一次显式 `session.history` / `session.subscribe` 的身份核对重置**——窗口内残片按畸形行有界跳过，不丢已确认事实。

**键别名表**：配对成功时登记 `entryId → key`。快照里 `Message.id = alias ?? clientUuidMap ?? entryId`，切回会话后 key 不变，展开态与滚动位置不丢。runtime 重启后表为空，assistant 与工具直发消息的 key 退回 entry id；带标记的 user 消息按 U1 取 `taiji.client-msg-id` 映射值，不退回。

**U1 写入恢复的配套**（宿主裁决已采纳，恢复 `taiji.client-msg-id` 写入；D2 接口簇 V 组）：
1. 写入形态：`pi.appendEntry("taiji.client-msg-id", { clientUuid, userEntryId })`（customType 常量 + 标记字面量沿用 dev-0.13.8 素材边界：常量第 52 行、三触发钩子 `message_start` / `turn_end` / `agent_end` 第 126～129 行；「第 98～117 行」单独取用不能工作，环境簇 E-28）。**现行实现 = FIFO 摘要队列（实现偏差 D-36，2026-12-08 dmg-r2-5 补记）**：待落盘映射 = `registerMsgIdMapper` 闭包内 `pendingMappings: PendingUserMapping[]`（`msg-id-mapper.ts:125`；闭包状态隔离见该文件头注——模块级 let 在 jiti 双路径加载下分裂实例）；input 钩子对多标记取末个（发送侧把权威 `u-<uuid>` 标记尾附在文本末尾，packages/core/src/domain/chat/useChat.ts:1061，正文粘贴的字面标记在前；`extractClientUuid` 返回 `matches[matches.length - 1]`，`msg-id-mapper.ts:100-103`）后剥离全部标记、入队 `{clientUuid, digest}`（digest = 剥离标记后提交全文的 FNV-1a）；user `message_end` 按队列序捕获——队头摘要命中即捕获，更深的未捕获项精确命中则惰性跳头清幽灵（队头起前缀永不落盘，warn 一次后绑定匹配项），均不命中按队列序绑定队头（pi 在 input 钩子后改写持久化文本：图片归一化提示追加（PS-109：非流式 `prompt()` 的 `_normalizePromptImages` hints 尾附 user 文本）/ `/skill:` 展开 / 提示模板展开，摘要只作幽灵证据不作捕获前提）；队列长度上限 32（`MAX_PENDING_CLIENT_UUID_QUEUE`，`msg-id-mapper.ts:61` / `:135-141`，触顶 warn + 拒新、标记仍剥离）；flush 按队列序消费已捕获项，`userEntryId` = `sessionManager.getEntries()` 对象身份反查（`msg-id-mapper.ts:115-120`，前提 = 事件 message 与持久化 entry.message 同一对象），仅宿主无 `getEntries`（测试桩 / 非 pi 宿主）才退回 `getLeafId()` 代理（`:198-200`）。该形态消解 dev-0.13.8 单槽 `pendingClientUuid` 的覆盖丢映射缺陷（steer / followUp 并发排队时后者覆盖前者）。
2. 重载路径 key 赋值：`Message.id = alias ?? clientUuidMap.get(entryId) ?? entryId`（同步段 ④），映射值自带 `u-` 前缀。
3. 静态扫描改写：packages/core/probes/chat-log/static-scan.mjs:259（`msg-id-mapper / identity-bind zero appendEntry`）与 `:300`（`identity write-side zero hits (taiji.client-msg-id / taiji:assistant-entry-id)`）两项以「零写入」为通过条件，恢复写入后必红；改断言为「仅允许 `msg-id-mapper.ts` 对 `taiji.client-msg-id` 这一种 customType 的 `appendEntry`」，`identity-bind` 与 `taiji:assistant-entry-id` 仍零命中。该文件已在任务根（`packages/core/probes/chat-log/`）。U1 写入恢复与本项改写在同一枝落地。
4. 身份取值（原未核项 INF-06 b 消解）：`userEntryId` 由 `getEntries()` 对象身份反查直接得到本条已落盘 user message 自身的 entry id，不再依赖「下一钩子时 `getLeafId()` 指向本条消息」的时序假设（pi 1.0.0 在两钩子之间是否追加别的 entry 不影响映射正确性）；`getLeafId()` 仅作无 `getEntries` 宿主的代理兜底，代理形态一次 flush 至多消费一项（leaf 只能指名一个 entry，`msg-id-mapper.ts:198-207`）。
5. live user key：runtime 在 delivery 提交最终文本时登记 `clientUuid`，按剥离内部标记后的内容摘要维护 per-session 队列；user `message_end` 消费同摘要队列，把 `u-<clientUuid>` 写入 `payload.key`，未命中才退回 `m-<uuid>`。[M4] 摘要两级（精确/前缀兜底）都未命中时增加**顺序捕获**兜底：空闲投递（occupancy idle）的 prompt 发起前置位顺序队头（busy/steer 不置位，退回现状），队头在途时首条失配 `message_end` 按序弹出队头 `clientUuid`——pi `/skill:` 展开改写（PS-24/PS-27）使登记文本与落盘文本两侧必然失配，摘要在结构上无解；受理抛错 / handled 终局（永无 `message_end`）回收队头。重载 key 仍由 `taiji.client-msg-id` custom entry 的 `clientUuidMap` 提供。identity-bind 在 verify 枝先停用消息体写入与注册，文件删除留到 filelog-retire。（与本节 extension 侧队列分工：本节 = 待落盘 `clientUuid` → `userEntryId` 映射，服务重载 key 回填；D-31 的摘要队列 = runtime 侧 live user key 赋值写 `payload.key`——两条队列各自服务 reload / live 一面，不合并。）

**runtime 重启后**：游标从文件长度重新得到，不需要任何种子步骤。消费方重连后取快照，instance 必变，规则 1 自然接受并整体替换。流式过程中重启时，新 runtime 没看到 `message_start`，而 stdout 上的 `message_update` 只有增量（基线事实 6），无法重建在途内容——快照用三态标记在途层，未知时消费方保留本地在途层，等该消息的确认到达后由持久层替换。`runStartupReattach` 与渲染端订阅并行（评审 P1-1 的窗口）不再有问题：快照在 reattach 完成前也能从文件切出，不依赖任何先到的记录；该窗口内异步段的 `get_entries` 会失败，走「降级」单一出口（无 leafId 核对 + warn，下一次快照再试），不影响同步段已回复的快照。

**确认先于快照**：快照装配的同步段先尾读再折叠，所以「文件已含某消息、runtime 的在途状态还没收到 message_end」时，该消息的 key 已在别名表里、在途状态已闭合，快照不会同时给出持久层副本与在途副本。

##### 7. taiji 自产内容的归类

| 内容 | 载体 | 快照可得性 |
|---|---|---|
| 提示行九 kind（pi-respawn / stream-warn / stream-error / turn-stopped / turn-truncated / skill / fork / compacting-reason / mobile-action） | 提示记录，append-only，key `n-<uuid>`，`afterOrdinal` 定位 | 同一次 runtime 生命周期可得；重启后消失（一次性语义） |
| 回合级终态 | `turn_complete` 记录，key = turnKey；core `turnInFlight` 派生不变 | 同上；重启后由快照在途段 + `occupancy` 交叉校验重建 |
| 变更集卡 | `file_changes` 记录（key = hostKey）；`changeSetInvalidated` 是 session 级 live-only 失效信号（无 hostKey、不落记录、不进快照） | 记录同 runtime 生命周期可得；重启后冷启动静态解析（登记表 #10 双管线差异不变）；重载后变更集状态由 `file_changes` 记录 + 工作区真值重算 |
| bash 执行行 | `bash_start` / `bash_aborted` 记录（执行态）+ `type:"message"` 且 `message.role:"bashExecution"` 的行的确认（闭合后） | 执行态同上；闭合后随文件持久 |
| 回合级在途（`isGenerating` 族） | 现行 `turnInFlight` 派生（`turn_start` 占位后无 `turn_complete`），`occupancy` 为交叉校验源 | — |
| 消息级 `status` | 在途层 = streaming；待确认层与持久层 = complete（现行 packages/core/src/domain/chat/effects/finalized-rebuild.ts:136-140 已是此口径，亲核） | — |

pi 文件里有对应 entry 的内容（custom_message / compaction / model_change / `role:"bashExecution"` 消息行 / system 消息）统一由确认承载：其 live 专任帧与 pi 自身的 `entry_appended` 事件不再进对话投影，只保留其它域的失效信号职责。专任帧逐帧清单（D2 接口簇 V-32 / 前提簇 FL-24 已核产点与消费点）：`message.bashResult`（产 packages/runtime/src/services/session/bash-dispatcher.ts:410，消费 packages/core/src/domain/chat/effects/registry.ts:776 与 packages/core/src/domain/chat/useChat.ts:879，已走 `applyEntryFrame`）、`message.customStart`（产 packages/runtime/src/infra/pi/event-adapter.ts:1270，消费 packages/core/src/domain/chat/effects/registry.ts:780，已走 `applyEntryFrame`）、`message.modelSwitch`（产 `event-interpreter-model-change-record.ts` 第 79 行——该文件已随退役删除，消费 packages/core/src/domain/chat/effects/registry.ts:817，独立 effect）、`message.compactionSummary`（产 `event-interpreter-compaction-record.ts` 第 93 行 与 packages/runtime/src/services/session/event-interpreter-compaction.ts:184，消费 packages/core/src/domain/chat/effects/registry.ts:844，独立 effect）；后两帧退役前须确认 `model_change` / `compaction` entry 经 `applyEntry` 产出同一 Message（见 packages/core/src/domain/chat/apply-entry.ts:762-766 有 case），逐帧对照归 filelog-retire 枝起点（INF-09）——**该确认已完成（ADR-0209 ④ 已执行）**：`message.modelSwitch` / `message.compactionSummary` 专任帧退役，两个产点记录文件（`event-interpreter-model-change-record.ts` / `event-interpreter-compaction-record.ts`）已删除，消费点随帧移除。

##### 8. 不变量（验收口径）

| 编号 | 不变量 | 机器检查方式 |
|---|---|---|
| 不变量 1（唯一） | 持久层内每个序号至多一条 | 规则 2 内置断言；开发模式重复即抛错；F-C4 每步断言 |
| 不变量 2（等价） | 任意「事件 × 快照 × 回放 × 重启 × 文件领先 × 路径变更」交错后，派生视图 ≡ 活跃路径上序号 ≤ W 的 entry 折叠 ∪ 序号 > W 的确认 ∪ 待确认层 ∪ 在途层 | 性质测试：固定种子随机 2000 步，每步与参照值比对（F-C4） |
| 不变量 3（旧快照） | 不满足规则 1 接受条件的快照不改变任何本地状态 | F-C4 含陈旧快照注入 200 次；F-C3 |
| 不变量 4（幂等） | 同一确认重复送达任意次，派生视图不变 | F-C4 含重复确认 200 次；F-M1 删规则 2 幂等判断即红 |
| 不变量 5（实时 = 重载） | 回合结束后，实时路径得到的派生视图与从文件重放的派生视图逐字段相同 | 现有 `apply-entry-equivalence` 测试扩到回合中途逐点取样；F-R1 确认序列 ≡ 文件行 |
| 不变量 6（计数） | token、思考、工具计数各恰好一次 | F-T1 轮头断言（事故值 8604 → 4471）；F-C1 |

#### 对基线的修订记录

| 编号 | 基线原文位置与读法 | 本设计读法 | 修订理由 |
|---|---|---|---|
| R-1 | §6.5「匹配」：待确认队列与文件新增行按序配对，不一致即标记需要整体快照 | role + 内容摘要配对；文件领先（行先于 `message_end` 被尾读看到）进未配对缓冲，不发帧不告警 | 基线事实 9：文件先于 stdout 写入。pi 领先 runtime 消费时（快流式常见）「行先到」是常态，按序配对会每条消息误报 |
| R-2 | §6.4 规则 1：`watermark < 本地 W` 即丢弃 | 三元比较：instance / n / watermark（规则 1） | 无标签树导航不改文件（事实 7）；taiji 代码当前无无标签调用点（D2 前提簇 FL-23、接口簇 V-08：仅 extensions/taiji/host-internals/src/host-commands.ts:67 一处且带标签），但 `ctx.navigateTree` 对所有已装载扩展开放且 `label` 可选，按可达面设计；只比 watermark 无法区分「路径变更」与「陈旧快照」；runtime 重启后 n 归零须由 instance 区分 |
| R-3 | §6.7：回合级状态改取 `occupancy` | 保留 `turn_complete` 记录与现行 `turnInFlight` 派生，`occupancy` 为交叉校验 | ADR-0201 折叠门以 `turnInFlight` 为唯一输入并要求 waiting / retrying 相位；改源属交互层改动，违反「保留交互层」前提 |
| R-4 | §6.3 `session.subscribe` 的 `entries` = 序号 > W 的确认（ring 回放） | `entries` 直接读文件（序号 > fromOrdinal 的活跃路径 entry） | 文件即日志，ring 对对话事实是第二份副本；读文件永不缺口 |
| R-5 | §6.3 `message.message_end` 带 `{key, ordinal?, entryId?}`，`entry` 形态不变 | 同拍配对成功时 `entry` 替换为文件 entry | 不变量 5 要求持久层持有 pi 的权威 entry（entry id、entry timestamp）；runtime 合成 entry 与文件 entry 字段不同 |
| R-6 | §6.5 快照装配「同步段内完成，中间没有 await」与「取 pi 的 leafId」并存 | 快照装配两段式：同步段在前（尾读 → 文件尾为叶 → 选窗 → 附三段，无 await，即时回复）；leafId 核对在后的异步段（`get_entries{since: 文件尾 entry id}`），判导航时 `pathVersion.n` 递增并另推 `session.snapshot` | `get_entries` 是 RPC 往返；放进同步段会打破 W 与附带段落的同时性，也会打破 `session.subscribe`「注册到 reply 无事件循环轮次」的不变量（D2 接口簇 V-20）。leafId 先取、尾读在后的旧次序会把两段之间 pi 的追加误判成导航（前提簇 PR-03），改为尾读在前后以返回的 `entries` 判定 |
| R-7 | §9.1：user 消息的 key 在实时与重载两条路径上都能得到 `u-<clientUuid>` | 当前合并结果上不成立（ADR-0212 ③ 已删 `taiji.client-msg-id` 写入：extensions/taiji/host-internals/src/msg-id-mapper.ts:14-18 亲核）→ 列为未决点 U1 | identity-bind 写入侧退役后，重载路径的 user key 来源需要重新裁决 |
| R-8 | §6.7：packages/core/src/domain/chat/effects/finalized-rebuild.ts:133-139 那条「streaming 保持到回合末尾」的规则随之删除 | 现行分支已删除（见 packages/core/src/domain/chat/effects/finalized-rebuild.ts:136-140 注释「规则 2 退役」，亲核），本设计沿用现状 | 基线写于 dev-0.13.8 视角；合并后该规则已不存在 |
| R-9 | §6.3 无主动快照推送；路径变化只随快照回复到达 | 新增 `session.snapshot` 推送帧；`message.epoch` 退役 | 断链 / 文件改写 / 配对失败发生在消费方没有请求的时刻，必须由 runtime 主动整体替换；原 epoch 帧的职责由 pathVersion 承载且不存在「先到记录」问题 |
| R-10 | 行号：packages/runtime/src/infra/pi/event-adapter.ts:1208、`:1210-1212`； packages/runtime/src/services/message-bus/message-bus.ts:505-510 | 合并后漂移为 packages/runtime/src/infra/pi/event-adapter.ts:1311（「事件流顺序 ≡ entry 追加顺序」）、`:1314`（「id 恒缺省」）； packages/runtime/src/services/message-bus/message-bus.ts:540-541（`seqCounter` 自增），均亲核 | 合并 dev-0.13.8 后行号变化 |
| R-11 | §6.5 活跃路径核对：装配快照时取 pi 的 `leafId` 与文件末行对照，开销待采样 | 保留，并增加尾读 `parentId` 断链检测作为即时信号 | leafId 核对成本已采样（接口簇 V-04、前提簇 §1.2：万条会话 `getEntries()` p50 0.069 ms / p99 0.153 ms，pi 侧两次线性扫合计 p50 0.3 ms / p99 1 ms），每快照一次可接受；断链检测的必要性 = 防未来扩展（当前 taiji 代码仅撤回一处带标签导航，label 行追加即被尾读看到），导航后首条追加必须当场识别 |
| R-12 | 对账表「31 行」 | 原运行 `api.md` 第 102～133 行为 32 个数据行（亲核 `grep -c`） | D2 已对账（接口簇 V-17）：该区间无表头、无分隔行，`awk` 计数 32；基线第 256 行「31 行」为误计，全文口径统一 32 |

### 开关与状态转移

本设计没有用户可见开关；下表登记否定条件谓词（规则 1 的接受 / 拒绝、规则 2 的幂等丢弃、配对失败、文件改写）、上限语义（尾读字节阈值、扣留批上限）、一次性语义（提示记录随 runtime 生命周期）与无条件保护句（pi 文件不写、投影永不合并、零定时器、可显示内容全纳入）。

| 对象 | 状态 | 动作 | 通道 | 会话边界 | 保护 | 处置 |
|---|---|---|---|---|---|---|
| 切回 session（分区已 hydrate、回合生成中） | 本地 W 旧、在途帧仍在到达 | `session.history` 返回快照：watermark ≥ 本地 W、pathVersion 不变 | 自动路径 | 同会话 | 否 | F-T1, F-C1（整体替换 + 在途按三态 + 序号大于 W 的确认继续应用） |
| 切回 session | RPC 回复晚到：快照 watermark 小于本地 W | `session.history` 返回陈旧快照 | 自动路径 | 同会话 | 否 | F-C3（规则 1 拒绝：零状态变化） |
| 切回 session | 上一行的拒绝态 | watermark ≥ 本地 W 的新快照到达 | 自动路径 | 同会话 | 否 | F-C3（规则 1 接受并替换——解除行） |
| 重连（WS 断开期间帧丢失） | 本地 W 落后于文件 | `subscribeSession(sid, W)` 回复序号大于 W 的活跃路径 entry + 在途 + 待确认 + 提示记录 | 自动路径 | 同会话 | 否 | F-T2, F-C2 |
| 重连 | 断开期间路径变更：pathVersion.n 大于本地 | subscribe 回复带新 pathVersion；或 subscribe 之后异步段判导航、推送 `session.snapshot` | 自动路径 | 同会话 | 否 | F-C7（整体替换 + 丢弃已加载前缀页） |
| runtime 重启 | 新 instance；游标从文件长度重得 | 快照 instance ≠ 本地 | 自动路径 | 跨会话（重启后） | 否 | F-T2, F-C10（整体替换；watermark ≥ 旧 W） |
| runtime 重启（流式中，pi 随之退出） | 在途正文从未落盘 | 新快照在途 = 已知空 | 自动路径 | 跨会话（重启后） | 否 | F-T2（未落盘内容不复活；哨兵计数 0 是正确终态） |
| runtime 重启（reattach：pi 存活继续写） | 新 runtime 未见 `message_start`，只收到增量 | 快照在途 = 未知 → 消费方保留本地在途层，直至该消息确认到达 | 自动路径 | 跨会话（重启后） | 否 | F-C10 |
| 撤回后刷新 | 活跃路径改变、label entry 追加 | revoke 成功 → `session.history`：watermark 递增、pathVersion.n 递增、leafEntryId 变化 | 命令通道 | 同会话 | 否 | F-S3 |
| 无标签树导航后的首条追加 | 新行 parentId ≠ 尾 entry id（断链） | 尾读检测 → pathVersion.n 递增 → 先推送 `session.snapshot` 再发确认 | 自动路径（扩展命令触发的导航） | 同会话 | 否 | F-C5（断链用例；当前树无无标签调用点，用例以测试扩展或合成 fixture 构造） |
| 无标签树导航、其后无追加 | 异步段：leafId 与文件尾不同链（`entries` 为空而 leafId ≠ 文件尾） | 快照装配异步段判导航 → pathVersion.n 递增、丢前缀页、按 leafId 回溯重新装配并广播 `session.snapshot`；重新装配不走 `pickWindowRange`，在 `parentId` 链上现算 turn 边界 | 自动路径 | 同会话 | 否 | F-C5（装配器收到 leafId 与文件尾不同链 → n 递增 + 广播；同链 → n 不变）；真机面登记取舍：pi RPC 无导航命令，导航只经扩展命令上下文 `ctx.navigateTree`（`label` 可选），taiji 代码仅撤回一处调用且带标签 `taiji:revoked`，无标签形态当前不可达（D2 接口簇 V-08 / V-09） |
| 异步段的良性竞争：同步段与 `get_entries` 应答之间 pi 继续追加 | 返回 `entries` 非空，新行接在文件尾之后 | 不动 pathVersion；落后行由下一拍尾读补齐 | 自动路径 | 同会话 | 否 | F-C5（快照装配期间 pi 继续追加 → n 不变、零快照推送） |
| 异步段 `get_entries` 失败 | `Entry not found`（since 指向伪造行 / 坏行）或 RPC 失败（reattach 窗口） | `Entry not found` → 退回最后一个 pi 已确认 entry id 重试一次；再失败或 RPC 失败 → 不做 leafId 核对，保持同步段快照 + warn，下一次快照再试 | 自动路径 | 同会话 | 否 | F-C5（降级用例）、F-C10（reattach 窗口） |
| LRU 驱逐后重订阅 | 分区已清、W 与各层随之销毁 | 驱逐 → `session.unsubscribe`；重进 → 快照整体建立 | 自动路径 | 同会话（跨驱逐） | 否 | F-S2 |
| 加载更早 | 本地已加载前缀页 | `session.history{cursor}` 返回序号更小的一页，按序号头部去重后前插 | 命令通道 | 同会话 | 否 | F-C7 |
| 加载更早 | pathVersion 变化（含异步段判导航后广播的快照） | 已加载前缀页丢弃；此后按新 pathVersion 重新翻页，旧前缀页不随翻页回复回来 | 自动路径 | 同会话 | 否 | F-C7（解除行：n 不变时前缀页保留；导航后「加载更早」用例） |
| 首次 hydrate（乐观气泡） | `send` 乐观气泡 key `u-<clientUuid>` 先于快照 | 快照替换各层；随后带序号的 `message.message_end{user}` 按 key 移除乐观气泡并写持久层 | 自动路径 | 同会话 | 否 | F-C4（含乐观 user 投递） |
| 首次 hydrate（agent 工具直发 user 消息，无 clientUuid 标记） | 无标记 | live key `m-<uuid>` 由 runtime 分配；重载后退回 entry id | 工具通道 | 同会话 | 否 | F-C6（live 与重载两侧均单份；key 退回不报错） |
| 查看离线会话（未激活、无 pi 进程） | 无 pi 进程 | `session.history` = 文件快照（leaf = 文件尾 entry），在途 = 已知空，不调 `ensureRestored` | 自动路径 | 同会话 | 否 | F-C9 |
| 尾读竞争：`message_end` 到达时该行未写完 | 游标停在半行之前 | `message_end` 无序号转发 → 待确认层；下一拍补全 → `message.entry_appended{key}` → 持久层 | 自动路径 | 同会话 | 否 | F-C3, F-C5（半行用例，合成 fixture：pi 1.0.0 下文件追加与 stdout 帧在同一同步段且文件在前，该交错对持久化角色不可达，规则 3 是防御路径——前提簇 §2.1 第 2 点） |
| 文件领先：行先于 `message_end` 被尾读看到 | 未配对行缓冲非空 | 不发帧、不告警；`message_end` 到达时配对 → 带序号转发 | 自动路径 | 同会话 | 否 | F-C5（文件领先用例；配对前零帧）。触发面不止快流式：工具秒回的两行相邻、U1 恢复后 custom 映射行与 user 行可在同一拍尾读可见、`_appendCustomMessage` 先落盘再发事件（前提簇 §2.1 第 3～4 点） |
| 配对失败：待确认队列非空、未配对行缓冲非空、role 与摘要均不匹配 | 可疑（pi 顺序漂移或文件被改） | warn + 推送 `session.snapshot`，不猜 | 自动路径 | 同会话 | 否 | F-C5（配对失败用例） |
| 文件改写（长度缩小 / 首行指纹变化） | 游标失效 | 游标置 0、全量重读、pathVersion.n 递增、推送 `session.snapshot` | 自动路径 | 同会话 | 否 | F-C5（改写用例） |
| 确认重复送达 | 持久层已有该序号 | 不写持久层，仍按 key 移除待确认层与在途层同一条 | 自动路径 | 同会话 | 否 | F-C4（重复注入 200 次） |
| 确认序号落在已加载窗口外（表外） | 异常 | 窗口外低序号：warn + 丢弃（状态零变化）；窗口内缺失序号（≤ W）：按权威 entry 回填（D-27）；文件改写由 `pathVersion` 递增推快照收敛 | 自动路径 | 同会话 | 否 | F-C4（表外注入） |
| 待确认层消息收到增量 | 提示帧晚到 | 丢弃，不报错 | 自动路径 | 同会话 | 否 | F-C4 |
| 已闭合块收到陈旧 delta（含序号缺口补拉场景） | 块已定稿 | 偏移门丢弃 | 自动路径 | 同会话 | 否 | F-C2, F-P2 |
| 运行中工具块 | `tool_call_start` 已应用、`tool_call_end` 未到 | `tool_call_update` 应用；toolResult 确认到达后丢弃 | 自动路径 | 同会话 | 否 | F-C8 |
| 已定稿 assistant 之后的工具执行窗口 | 消息级 complete、工具运行中 | `isGenerating` 族保持 true 至 `turn_complete` | 自动路径 | 同会话 | 否 | F-C8 |
| 静默追加的 entry（system 提示词等真静默行 / `_recordSelection` 的 model_change / 后台压缩 compaction / label / thinking_level_change） | 无 RPC 事件或原运行零记录 | 尾读确认 → 持久层，滞后 ≤ 1 拍。工具集变更 system 行例外：pi 1.8.0 逐条发 `message_end{system}`，尾读按角色+摘要配对走带 key 确认（[m5]） | 自动路径 | 同会话 | 否 | F-R1（原登记取舍项须在对照中命中，不再显式排除） |
| pi 自身的 `entry_appended` 事件与尾读确认指向同一 entry | 两条通路 | 只有尾读确认进对话投影；pi 事件只作其它域失效信号 | 自动路径 | 同会话 | 否 | F-R1, F-R2 |
| 超过字节阈值的行（含图工具结果，单行数 MB） | 单行字节数 > `TAIL_READ_INLINE_MAX_BYTES`（256 KB） | 不进 `JSON.parse`，只登记 `{ordinal, entryId, type}` 并发同形确认帧，正文经现有索引按需读；免摘要配对，只按 role + 字节数量级与待确认队列头弱匹配 | 自动路径 | 同会话 | 否 | F-N1, F-C5（阈值用例：阈值以下全文；阈值以上确认帧无 entry、不进 `JSON.parse`；弱匹配命中带 ordinal） |
| 超阈值行弱匹配不命中 | 待确认队列头的 role 或字节数量级对不上 | 不告警、不触发整体快照；队首 `message_end` 无序号转发进待确认层，由下一次快照整体替换收口 | 自动路径 | 同会话 | 否 | F-C5（超阈值不匹配用例） |
| 扣留批（ack 滞后合并） | 消费方未 ack | 达上限即放行 | 自动路径 | 同会话 | 否 | F-K1 |
| mobile 壳重连 | `App.vue` connected watch 直调 `refreshHistory` | 同一快照路径；壳层适配层对快照 reply 整对象透传 | 自动路径 | 同会话 | 否 | F-C11 |
| btw 线回放 | 线 session 独立文件 | 同机制；`btw-replay.ts` 头注 = 文件即日志语义 | 自动路径 | 同会话（线） | 否 | F-C11 |
| 提示记录（notice / turn_complete / file_changes / bash_start） | 同一次 runtime 生命周期内已发出；重启后不保留 | 切回 / 重连 → 快照段带回；重启后消失 | 自动路径、命令通道、工具通道 | 同会话（重启后不保留） | 否 | F-R3, F-T2 |
| 提示记录产生时锚定消息尚未确认（user 行在未配对缓冲或待确认层，无序号） | `afterOrdinal` 无值可取 | `afterOrdinal` 取当前 W，提示记录挂到当前持久层尾部（显示顺序兜底，不随后续确认重定位） | 自动路径、命令通道 | 同会话 | 否 | F-R3（skill 提示行先于 user 消息确认到达的用例） |
| `notice.append` 到达时会话尾读状态未建立 | 无游标、无尾序号 | 拒绝 + 错误 reply（错误码沿用现行 `NOTICE_APPEND_LOG_UNAVAILABLE`），不产记录；reply 载荷带 `sessionId` | 命令通道 | 同会话 | 否 | F-R3（mobile-action 通知行） |
| 验收实例与数据目录 | 并发 case 争用 | 启动 / 清理 dev 实例 | 自动路径 | 跨会话 | 否 | F-T1, F-T2, F-R1, F-R3, F-S3, F-I1, F-N1, F-P1, F-P4, F-G1, F-G3（资源 `app-instance` 串行 + 按 PID 清理） |
| pi 会话文件（无条件保护：runtime 不写、零新增字段） | 完好 | runtime 任何路径写入 | 自动路径 | 跨会话 | 是 | F-S1（静态扫描：runtime 对 `agent/sessions` 零写点、host-internals 零 `taijiMsgId` 写入） |
| pi 会话文件 | 被工具命令改写（追加伪造行 / 整文件重写） | 尾读与快照装配 | 工具通道 | 同会话 | 是 | F-C5（改写后游标重置、整体快照、投影收敛；runtime 仍未写文件） |
| pi 会话文件 | 被并发进程改写（另一 pi 实例 / 人工编辑） | 尾读与快照装配 | 命令通道 | 同会话 | 是 | F-C5（首行指纹变化 → 日志身份换新；断链 → 路径变更） |
| pi 会话文件消息体字段（零新增） | 现行分支在开发数据目录已写入 `taijiMsgId` 的存量文件 | 读取 | 自动路径 | 跨会话 | 是 | F-I1（新运行写出的文件零 `taijiMsgId`；存量字段读侧忽略、不报错） |
| pi 源码与二进制（无条件保护：不修改、不 fork） | 任何状态 | 改动 | 命令通道 | 跨会话 | 是 | F-S1（`check-pi-semantics` 四包版本一致 + 改动范围 ⊆ 任务根，`node_modules` 不在根内） |
| 对话流投影（无条件保护：单入口接纳、永不合并，持久层每序号至多一条） | 可能被改写者：在途帧、晚到的 RPC 回复、CDP 改写 renderer 内存、并发 runtime 实例 | 任何帧 / 快照到达 | 自动路径 | 同会话 | 是 | F-C4（每步断言唯一性；重复确认与陈旧快照注入后仍成立）、F-M1（删规则 2 幂等判断即红） |
| 节拍（无条件保护：零定时器、零文件监视） | 可能被改写者：本任务新增代码、后续 PR | 新增 `setTimeout` / `setInterval` / `fs.watch` | 自动路径 | 跨会话 | 是 | F-S1（扫描范围由 `git diff --name-only <baseCommit>` 推导） |
| 对话流可显示内容（无条件保护：全部纳入） | 可能被改写者：新增组件 / 新帧类型 / 新 entry 类型未登记、后续 PR | 新增或改动对话流显示内容 | 自动路径 | 跨会话 | 是 | F-R2（对账表机检：来源 → 载体映射缺失即红） |

## 验收是什么

本次验收重点：尾读确认序列与文件行逐条相同（含原运行显式排除的全部 entry 类型）、任意交错下派生视图 ≡ 参照值（三个事故复现文件 fixture + 性质测试 + 语义变异）、真机切回 / 重连 / 重启 / 撤回零重复、每拍尾读耗时在预算内，以及交互层与 GPU 成果复用后的回归对照。
验收判据 = acceptance.md 的实机 case 全绿。

## 树形拆分

主干内容（trunk gate 前必须落地，对应基线 §10.1 阶段 1～2）：shared 协议字段（快照 reply 的 `watermark` / `pathVersion` / `pending`，确认帧）；runtime 尾读器最小集（每拍尾读、配对、确认帧、快照附水位）；core 六条规则（`applySnapshotTo`（见 packages/core/src/domain/chat/store.ts:537）与 `applyRecord`（`:716-778`）重写，删除五规则、纪元分支、锚拼接；`applyRecordAt`（`:781-785`）只是单条应用，不改）；切回与重连两个入口改走快照 + 确认。主干出口 = F-T1 / F-T2 真机绿；F-C1 / F-C2 / F-C3（filelog-core 枝轻量）同期由红变绿，作为等价的进程内证据面。

任务根：
- packages/shared/src/
- packages/core/src/domain/chat/
- packages/core/src/domain/session/
- packages/core/src/coordination/
- packages/core/src/transport/
- packages/core/probes/chat-log/
- packages/core/probes/chat-log-filelog/
- packages/runtime/probes/chat-log/
- packages/runtime/probes/chat-log-filelog/
- packages/runtime/src/services/session-log/
- packages/runtime/src/services/session/
- packages/runtime/src/services/message-bus/
- packages/runtime/src/services/background-task/background-task-bundle.test.ts
- packages/runtime/src/services/ports/
- packages/runtime/src/transport/
- packages/runtime/src/infra/pi/
- packages/runtime/src/infra/logger.ts
- packages/runtime/src/__tests__/
- packages/runtime/test/
- packages/runtime/src/index.ts
- packages/runtime/src/interfaces.ts
- packages/ui/src/features/chat/
- packages/ui/src/locale/
- packages/renderer/src/composables/features/sidebar/
- packages/renderer/src/composables/features/chat/
- packages/renderer/src/composables/panel/
- packages/renderer/src/components/panel/
- packages/renderer/src/components/sidebar/SessionItem.vue
- packages/renderer/src/stores/btw-replay.ts
- packages/renderer/src/stores/chat.ts
- packages/renderer/src/__tests__/
- packages/mobile-renderer/src/shell/
- packages/mobile-renderer/src/__tests__/
- packages/mobile-renderer/src/features/__tests__/
- packages/mobile-renderer/src/locales/
- extensions/taiji/host-internals/src/
- extensions/taiji/host-internals/probes/
- e2e/chat-log/
- e2e/fixtures/chat-log/
- .agents/skills/verify-taiji/
- scripts/check-chat-log-completeness.mjs
- scripts/check-chat-log-completeness.d.mts
- scripts/lib/chat-log-ast.mjs
- scripts/lib/chat-log-ast.d.mts
- scripts/render-sampling/
- scripts/check-session-hidden-surface.mjs
- taste-lint/rules/no-chat-ops-in-components.mjs
- scripts/check-cross-process-literals.mjs
- docs/pi-semantics.json
- docs/chat-log-filelog/
- docs/chat-log/
- docs/adr/decisions.md
- docs/CONTEXT.md
- docs/architecture/data-source-registry.md
- docs/constraints.json
- docs/testing/e2e-map.json
- docs/testing/domain-slices/
- docs/testing/render-sampling.md
- docs/todo/chat-log-restart-watermark-rebase.md
- docs/testing/zero-mock-pool.json
- .githooks/check-test-extremes.mjs

任务根扩注：`packages/runtime/src/services/session-log/` 在根内是为了拆解退役——`InflightTracker`（定义在 `session-log.ts` 第 172 行）是交互层复用所需的居民，先迁出再删日志核心；迁出落点按包内惯例：`InflightTracker` → `packages/runtime/src/services/session/event-interpreter-inflight-tracker.ts`（与 `event-interpreter-block-tracker.ts` 同目录同命名）。`chatLogConfig` 仅余 `TAIJI_CHAT_LOG_ANCHOR_TURNS`（随该 env 退役，不迁）；`ChatLogDeltaMode` / `parseChatLogDeltaMode` 已随 U9 删除。`extensions/taiji/host-internals/src/identity-bind.ts` 在根内是为了删除；`packages/core/probes/chat-log/` 在根内含 `static-scan.mjs`（`:259` / `:300` 两项零写入断言随 U1 改写，见「U1 写入恢复的配套」）；`docs/chat-log/` 在根内是为了把原运行文档标为被替换并留指针；真机剧本实体住 `.agents/skills/verify-taiji/scenarios/chat-log-*.mjs`（workspace 级共享、不入 git，备份 = `refs/skills-snapshot`），经 `e2e/chat-log/*.mjs` 薄壳调用，薄壳与 fixture 在根内。生长期 D-25 扩注：`packages/renderer/src/stores/chat.ts` 承载 core `setGapHistoryRefreshPort` 端口的壳层接线（端口定义 `packages/core/src/coordination/subscription-state.ts:164`；移动端同款接线 `packages/mobile-renderer/src/shell/app-runtime.ts:141`）；`packages/runtime/test/` 承载新协议可选字段的 bundle 契约测试；`packages/runtime/src/services/background-task/background-task-bundle.test.ts` 承载空翻译批次仍触发尾读的调用次数契约；`.agents/skills/verify-taiji/` 承载真机剧本与 runner 的就地维护（含实例清理）。prune 收尾 D-34 扩注：`packages/runtime/src/interfaces.ts` 承载 `ISessionService` 的 `sessionExists?` 可选成员挂点（[prune A1-3] `session.history` / `session.logDump` 入口在场判定契约）——公共门面接口文件，成员不拆分迁根。finish 二跑扩注：`.githooks/check-test-extremes.mjs` 仅因已还原的历史触碰进入范围核对白名单（b68839bcc 字节级还原，HEAD 与 root 基线逐字节一致）；禁改路径与禁改豁免仍约束该文件，不得再改。

禁改路径：
- node_modules/@earendil-works/（pi 实装：不修改、不 fork：AGENTS.md:50 MANDATORY）
- apps/electron/main/
- packages/session-delivery/
- packages/subagent-core/
- packages/zcode-subagent-cli/
- extensions/universal/
- extensions/taiji/canvas/
- extensions/taiji/system-prompt/
- extensions/taiji/system-prompt-trace/
- extensions/shared/
- packages/shared/src/constants.ts（ENV_WHITELIST_PREFIXES SSOT）
- scripts/merge/
- .githooks/
禁改豁免（宿主裁决放行的已发生触碰；清单本体对后续枝工作约束力不变）：
- .githooks/check-test-extremes.mjs（b68839bcc 对修复期越根编辑做字节级还原，HEAD 与 root 基线 7f5cf712 逐字节一致）
- packages/shared/src/constants.ts（76abbb059 将波次 2 误落的预算常量迁出到 packages/runtime/src/services/session/chat-log-budgets.ts，HEAD 与基线一致，ENV_WHITELIST_PREFIXES SSOT 未变）

| 枝名 | 目标 | 依赖 | case |
|---|---|---|---|
| filelog-runtime（契约新面，高风险） | 尾读器完整集（文件改写识别、断链检测、字节阈值 `TAIL_READ_INLINE_MAX_BYTES` = 256 KB 与超阈值弱匹配、bashExecution 行直通）、快照装配两段式（同步段三入口共用 + 异步段 leafId 核对与单一降级出口）、`session.snapshot` 推送、`session.logDump` 新语义、尾读耗时采样、pi 语义登记与探针 | trunk | F-C5, F-N1, F-R4 |
| filelog-core（高风险） | 六条规则完整集（在途三态、路径变更丢前缀页、表外转移）、提示记录 `afterOrdinal` 挂载（锚未确认时挂持久层尾部）、入站缺口判定改序号、回合级派生不回潮、性质测试、语义变异 | trunk | F-C4, F-C6, F-C7, F-C8, F-C9, F-C10, F-C11, F-S2, F-M1 |
| filelog-verify | 真机场景改造（R1 / R3 / S3 / I1 / S4）与交互层回归（P1 / P2 / P4 / G1 / G2 / G3 / K1）；U1 `taiji.client-msg-id` 写入恢复（结构适配，不按行区间回滚）与 packages/core/probes/chat-log/static-scan.mjs:259 / `:300` 两项断言改写同枝落地 | filelog-runtime, filelog-core | F-R1, F-R3, F-S3, F-I1, F-S4, F-P1, F-P2, F-P4, F-G1, F-G2, F-G3, F-K1 |
| filelog-retire | 拆解退役 `session-log/`：先迁出 `InflightTracker`（→ `services/session/event-interpreter-inflight-tracker.ts`；`ChatLogDeltaMode` / `parseChatLogDeltaMode` 已随 filelog-verify U9 删除，不再迁出），再删日志核心（`fold.ts` / `record-kinds.json` / `session-log-seeder.ts` / `session-log-service.ts` / `session-log.ts` / `snapshot-notices.ts` / `config.ts` 余部）；删除 `identity-bind.ts`、`message.bind` / `message.epoch`、`TAIJI_CHAT_LOG_ANCHOR_TURNS`、record 帧的 `seq` / `epoch` / `durableKey` 字段；约束 C-state-21 / 23 / 24、C-data-30 改写；数据源登记 #100 / #101（去纪元部分）/ #102 / #104 改写（#99 / #103 内容不变，前提簇 FL-35）；ADR 新条与 0200～0206 标注被取代；完备性机检改写（C-state-24 的机器副本 `record-kinds.json` 随目录删除，hook 同步改写）；静态扫描余项 | filelog-verify | F-S1, F-R2 |

## 非功能设计

| 项 | 类别 | 不做会怎样 | 预计多久出问题 |
|---|---|---|---|
| 尾读开销预算：活跃会话的事件拍每触发点至多一次 `stat` + 一次增量 `readSync`（一拍 N 条 `message_end` 为 N+1 次空转，见 C7-8；非活跃会话浏览的强扫与全文件装配见 C7-7），无新增字节时读 0 字节；每拍耗时 p99 小于 2 ms（验收口径 = 3 轮 p99 轮间中位数 + 采样窗口两端 5 分钟平均负载 < 逻辑核数，见 D-35），成立条件 = 超阈值行不进 `JSON.parse`（前提簇采样：常规行 p99 在 0.07～0.9 ms，余量 ≥ 2 倍；含 1～3 MB 行全文解析 max 2.3 ms 越线，省略正文后回到 0.3 ms 内；采样只含文件侧读取与解析，RPC 往返与 WS 出站由 F-N1 真机补）；单行字节数 > `TAIL_READ_INLINE_MAX_BYTES`（= 256 KB，代码常量）的行只登记 `{ordinal, entryId, type}`，不读正文 | 性能 | 流式期每拍的文件 IO 在大文件与含图行上抖动，runtime 事件循环延迟 → delta 批迟到、流式卡顿 | 立即（首个含图长会话） |
| 尾读失败单一降级出口：读失败 / 半行 → warn + 游标不前进（下一拍重试）；畸形 JSON → warn + 游标停坏行前重试，同一坏行连续 `MALFORMED_SKIP_STRIKES`（= 2）拍未恢复 → 有界跳过 + 推送整体快照；配对失败 → 推送整体快照；异步段 `get_entries` 失败（`Entry not found` 退回最后一个 pi 已确认 entry id 重试一次，再失败或 RPC 失败）→ 不做 leafId 核对 + warn，下一次快照再试。所有尾读路径走同一个降级函数 | 可靠性 | 多入口各自降级时游标停在坏行之后静默丢确认，投影停在旧状态且无信号 | 下一次 pi 升级（≤3 个月） |
| pi 语义登记 + 版本门禁：事件顺序 = 文件追加顺序、`message_end` 先于追加、`entry_appended` 仅 custom 类、落盘同步追加四条登记进 `docs/pi-semantics.json` 并各配探针 | 可靠性 | pi 改成异步落盘或改变顺序后，尾读拿不到或拿错序号，且无信号 | 下一次 pi 升级（≤3 个月） |
| runtime 内存边界：只保存游标、待确认队列、未配对行缓冲、键别名表、在途状态、提示记录、文件行派生索引 `fileIndex`（entryId → 物理行号 / parent / clientUuid 三张 id 级 Map，无正文，规模 O(文件行数)，定义见 `packages/runtime/src/services/session/tail-reader-file-index.ts`），以及两份有界读缓冲——`recentLines`（每会话至多 64 行（`RECENT_LINE_LIMIT = 64`，代码常量）的文件行解析正文滚动窗口，单行上界 = `TAIL_READ_INLINE_MAX_BYTES` 256 KB，供晚到 `message_end` 配对收口，确认后仍保留、随 runtime 生命周期常驻）与 `fileSnapshotCache`（单槽文件派生窗口 `messages` 缓存，键含文件身份 / 游标 / 路径版本 / 待确认与在途签名 / 查询参数，任一变化即失效）——均为内存读状态，不落盘，非日志副本；未配对行缓冲有上限（`UNMATCHED_LINE_LIMIT` = 256 行，超限即视为配对失败走整体快照） | 容量 | runtime 重新长成日志副本，架构回潮 | 立即（首个长会话） |
| 重同步诊断记录：每个重同步入口一条 runtime 日志（callsite、sessionId、watermark、pathVersion、leafEntryId、确认数、在途数、提示数；不记正文与图片），无开关 | 可靠性 | 下一次重复事故无法归因触发器 | 下一次事故 |
| 存储格式演进：pi 文件零新增字段，无迁移；存量 `taijiMsgId` / `taijiEntryId` 字段读侧忽略，重建代价 = 零（两字段不再有任何读者） | 可靠性（持久化格式） | 不声明则无人知道存量字段可以留着不管 | 不适用（无迁移动作；首次有人想「清理存量字段」时） |
| 性质测试与语义变异进 CI 固定环节（R1 升级） | 业务安全 | 六条派生规则的回归没有机器防线，下一次改 core 派生即可能回潮 | 下一次改 core（≤3 个月） |

### 显式不做

| 项 | 理由 | 代价 | 反例 | 题目提及 | 重审触发 |
|---|---|---|---|---|---|
| `textFinalized` 作 live-only 判据 | 对抗审查三个反证（`sources.md` 裁决记录 2026-11-28 第 1 行；用户未逐字点名该判据） | — | — | 是（题目方向否决） | 不重审（`sources.md` 裁决记录 2026-11-28 第 1 行） |
| B 族双日志补身份 | 仍是两条日志靠身份对齐，窗口结构性存在 | — | — | 是（题目否决） | 不重审（`sources.md` 裁决记录 2026-11-28 第 2 行） |
| 向 pi 文件写 `taijiMsgId` / `taijiEntryId`；修改 pi 源码或 dist | 裁决 ② + AGENTS.md:50 MANDATORY | — | — | 是（题目否决） | 不重审 |
| 定时器、`fs.watch`、轮询文件 | ADR-0190 禁令；ADR-0122 ② 禁监视存储模拟实时 | — | — | 是（题目禁令） | 不重审 |
| 跨 runtime 重启的 assistant live key 稳定 | 简化实现 + 代价：重启后 key 退回 entry id，回合展开态与滚动锚重置（与现状一致） | — | — | 否 | 用户报告重启后展开态丢失成为问题 |
| 流式中 runtime 重启后在途内容重建 | stdout 上的 `message_update` 只有增量（基线事实 6），新 runtime 无从重建；在途层「未知」时消费方保留本地 | — | — | 否 | pi 的 `message_update` 改回全量消息 |
| 无标签且其后无追加的树导航在非快照时点即时可见 | 文件不变、stdout 无事件（基线事实 7；D2 接口簇 V-11）；快照时点以 leafId 为准，追加时断链检测当场识别。当前树无无标签调用点（仅撤回一处带标签） | — | — | 否 | 新增无标签导航调用点且用户可见（重审前提：`ctx.navigateTree` 对所有已装载扩展开放、`label` 可选，INF-10） |
| 重叠重启（runtime 重启窗口内再重启：旧实例未退、新实例已连，消费方在两个实例间翻转） | 快照接受条件「instance ≠ 本地 → 无条件接受」假设同一消费方同一时刻只连一个 runtime 实例；重叠重启概率低 | 重启窗口内对话流可能在两份快照间翻转 | — | 否 | F-C10 重启用例断言「回复只来自当前实例」转红，或用户报告重启窗口内对话流在两份快照间翻转（PR-07） |
| 提示记录跨 runtime 重启落盘 | 原运行 U10 裁决：一次性通知语义保持 | 停止 / 截断 / 崩溃恢复等提示行重启后消失 | — | 否 | 用户要求跨重启保留提示行（届时改为 pi custom entry 再裁决） |
| `responseId` / `timestamp` 作身份 | 上游 optional 且无唯一性契约 | — | — | 否 | pi 上游给出唯一性契约 |
| 思考链流式期逐 token 渲染 markdown | 交互层裁决（ADR-0205 ⑤） | — | — | 否 | 用户要求流式可见思考正文逐字渲染 |
| GPU 条目之外的视觉改动 | 题目只要求减负，不改视觉 | — | — | 否 | 用户提出视觉变更 |
| tee 采样 | 与 logger 逐行原样写铁律冲突（原运行 A#3） | — | — | 是（题目提及的性能减负项，裁决不做） | tee 体积成为磁盘 / IO 问题且有「采样不丢记录」证据的方案 |
| `message.text_delta` 在 subagent-tee 路径的退役 | tee 依赖逐条 `message.text_delta` 产 `subagent.stream_chunk`（B2 chunk 契约） | — | — | 否 | subagent-tee 改造为消费记录流时 |
| subagent 虚拟分区的日志底座 | 走 `subagent-tee` 独立通路，不经 session 日志 | subagent 流式内容不经会话日志，切回后的对账依赖独立通路 | — | 否 | subagent 流式通道并入 session 日志时 |
| fork 分支状态翻转行进日志 | 无 session 归属（源 = 全局 `config.sessions`） | 切回后该状态行不可得 | — | 否 | 分支状态行被报告在切回后丢失 |
| 变更集卡冷启动静态解析改为记录 | 变更集无文件对应 entry；live 侧以 `file_changes` 记录为唯一来源，重启后冷启动静态解析（登记表 #10 双管线差异不变） | 实时与重载时变更集卡可能不同 | — | 否 | `fileChanges` live ≠ reload 被报告 |
| delta 条目级 concat | ADR-0206 未决：条目数是 P1 指标的分母 | — | — | 否 | P1 指标分母改为内容量（字符数） |
| 超阈值行的单条序号级正文读取 RPC | 正文消费两类各有既有通道：图片走 attachment / image-cache，文本随所属 turn 窗口读（`cursor` 翻页）；单条 RPC 是第三条读路径 = 重复保险 | — | — | 否 | 超阈值行正文在对话流内不可见被报告 |
| 存量 `taijiMsgId` 字段清理 | 读侧忽略即可；清理需改写 pi 文件，而 runtime 不写 | — | — | 否 | 字段造成解析问题 |
| runtime 侧日志副本 / journal / 日志轮转 / 容量阈值 | 文件即日志，runtime 无日志本体 | — | — | 否 | pi 文件不再是 append-only |
| card-02/A2-1（delta 合并器 authoritative 表按连接生命周期回收，不对单订阅者上限化） | authoritative 表以连接生命周期为界，断开即清；上限化会破坏迟到 ack 的偏移门控依据 | 上限化需重新设计迟 ack 语义并补真机回归，约一天 | 恶意订阅者 ack 一次后无限收块 → 内存线性增长直至断连；held 批上限（4096 条/1MB）不覆盖该表 | 否 | ADR-0206 迟 ack 语义重开，或订阅者断连内存增长成为用户可见问题 |
| card-03/A3-3（已确认行等长就地改写不做事件拍检测） | 设计只声明缩长/首行 id/断链三种检测；等长改写需内容哈希核对，与「每拍至多一次 stat+一次增量读」预算冲突 | 全行哈希缓存 + 每拍核对将重写 F-N1 热路径，约两天 | 外部工具等长改写已确认行 → 实时视图与重载视图正文不一致，重启后自愈 | 否 | F-N1 预算重裁允许每拍哈希核对，或实时 / 重载正文不一致被用户报告 |
| card-03/A3-4（整文件放大改写不做事件拍首行身份核对） | 事件拍不做首行身份核对（预算约束）；改写为更大文件由下一次显式 history/subscribe 的身份核对重置，窗口内残片按畸形行有界跳过、不丢已确认事实 | 每拍首行读违反 F-N1 p99 预算 | 整文件改写更大 → 一次误报路径变更 + 序号空间错位，直到下次显式请求才修正 | 否 | 窗口内残片被报告为可见错位，或 F-N1 预算放宽（语义出口见「文件改写识别」） |
| card-07/C7-5（fact-check 依据列不随交付演进回写重核） | fact-check 依据列是 D2 时点核实记录，交付演进不回写；现行契约以 design.md / api.md 为准 | 59 个锚点逐一重核回写约半天 | 读 fact-check 旧行号核对 HEAD 代码会扑空 | 否 | 按 fact-check 行号核对 HEAD 扑空造成实际误判时批量回写 |
| card-07/C7-7（非活跃会话浏览的强制扫盘与快照装配全文件解析不做缓存层改造） | 非活跃会话浏览走 findScannedSession 强扫是既有组合根行为；活跃会话预算由 F-N1 实测约束，不受影响 | scan 缓存层改造 + 回归约一天 | 400 会话离线浏览触发 3 次强扫 + 每次快照装配全文件解析 | 否 | 离线会话浏览延迟成为用户可见问题，或 scan 缓存层独立立项 |
| card-07/C7-8（一拍 N 条 `message_end` 触发 N+1 次尾读不做合并） | 每条 message_end 各一拍尾读是确认及时性的正确性驱动（空翻译批次尾读契约）；无新增字节时为 stat+0 字节空转，F-N1 真机预算实测绿 | 合并为每事件循环拍一次需重证确认时序不回归 | 一拍 N 条 message_end 触发 N+1 次尾读（无新增字节时均空转） | 否 | F-N1 真机预算转红，或确认时序重证手段就绪时合并拍 |
| card-09/C9-1（不做密钥 / 敏感内容拦截与脱敏通道） | 文件即日志忠实落盘事实原文，密钥改写破坏唯一有序事实源的正确性；输入侧防护属宿主（pi）职责，dev 阶段数据目录隔离 | 拦截层 + 边界形态回归约两天，且与事实完整性契约冲突 | 用户粘贴 sk- token → 原文入会话文件（0644） | 否 | 用户提出密钥 / 敏感内容拦截需求（输入侧防护另立项） |
| card-09/C9-2（存储文件及父目录权限位沿用缺省，不做收紧策略） | 数据目录根 0700 已隔离；文件 0644 沿用 pi 缺省，收紧权限属部署态策略非本交付目标 | chmod 策略 + 跨平台验证约一天 | 多用户主机上同组用户可读会话文件 | 否 | 多用户主机部署成为支持场景（chmod 策略另立项） |
| card-05/6（尾读阈值不引入 env 配置面） | 尾读器族零 `process.env` 读取已静态核实（card-05-static.mjs），阈值保持代码常量；env 化引入配置登记与双档位测试负担 | env 化 + 配置登记 + 回归约一天 | 部署侧需要按环境调整尾读阈值 | 否 | 部署侧提出按环境调整尾读阈值需求 |
| card-07/3-real-machine（攻击轮不复跑 11 条真机 case） | 攻击纪律禁止占用 acceptance「资源」列声明的资源键；真机回归由 verify 枝门禁与 finish 全量重跑承担 | 攻击轮自建 11 条真机实例约一天 | 真机侧行为与进程内探针结论分歧 | 否 | finish 全量真机绿之后仍有真机回归被报告 |
| card-07/7-real-host（WS 服务端 + 组合根实走未做） | 需要应用实例资源键；RPC 语义已由进程内真实 SessionMessageHandler 实走覆盖 | 组合根装配实走环境约半天 | 组合根装配缺陷导致 RPC 行为分歧 | 否 | F-T 系真机红或组合根装配面被改动 |
| card-07/8-D3-non-ENOENT（statSync 非 ENOENT 错误注入未做） | macOS 权限位无法构造 EACCES 场景；非 ENOENT 读错误已由统一降级出口（读失败 → warn + 持有状态 + 错误回执）承担 | Linux 容器注入环境约半天 | EACCES / EBUSY 场景出现且降级出口失守 | 否 | 非 ENOENT stat 错误被用户报告 |

### 编号对照

| 编号 | 含义 |
|---|---|
| G1～G11 | 本文「背景与目标」目标清单编号 |
| R-1～R-12 | 本文「对基线的修订记录」行号（对 `baseline/filelog-first-principles.md` 的修订） |
| U1～U9 | 本文「未决点」节编号（需宿主或用户裁决的读法，每条附建议） |
| FL-01～FL-40 | 本文「方案依赖的论据清单」编号，D2 三簇已核实，结论在备注列与 `fact-check.md` §3 |
| I-01～I-46 / V-01～V-46 / INF-01～INF-10 / C-01～C-09 | `fact-check.parts/interfaces.md` 的编号：接口核实表行 / 论据核实行 / 未核实风险 / 与基线及原运行的冲突；合并表见 `fact-check.md` §2 / §3 / §5 / §7 |
| E-01～E-33 | `fact-check.parts/environment.md` 的论据核实行；合并表见 `fact-check.md` §1 / §3 |
| PR-01～PR-10 | `fact-check.parts/premises.md` 的未核实风险（前提风险），与本文「对基线的修订记录」R-1～R-12 区分；合并表见 `fact-check.md` §5 |
| 事实 1～9 | `baseline/filelog-first-principles.md` 第四节的九条已核实事实（pi 1.0.0 dist 亲核） |
| P1-1～P1-6 / P2-1～P2-11 | `baseline/delivery-adversarial-review.md` 对现行分支登记的缺陷编号 |
| F1～F8 / F-2026-11-30-1～17 | `../chat-log/t1-rootcause.md` 登记的缺陷发现编号 |
| F-T / F-C / F-R / F-S / F-P / F-G / F-K / F-I / F-N / F-M | 本运行 acceptance.md 的 case 编号前缀：真机（T）、core 轻量探针（C）、runtime 侧（R）、静态与入口（S）、性能（P）、GPU（G）、ack 合并（K）、键别名（I）、尾读预算（N）、变异（M） |
| card-NN / XN-N | 文件即日志运行 prune（攻击面复审）的发现记号：`card-NN` = 攻击卡片（01～09），`XN-N` = 发现 id（首字母 = 卡片分组字母，其余 = 卡片内序号）；登记台账 = 运行产物 `.run/prune-findings.json`（不入 git），裁决正文（理由 / 代价 / 反例）已逐字落「显式不做」表 |
| card-NN / 探针号（如 card-05/6、card-07/3-real-machine） | prune 覆盖回报的探针记号：清单「探针形态」小节的检查项在攻击轮未执行或执行受限时登记进「显式不做」表；探针全集与逐项回报 = 运行产物 `.run/prune-coverage.json`（不入 git） |

## 未决点

需宿主或用户裁决的读法，每条附建议。核实义务归 D2。

裁决（2026-12-01，宿主）：U1～U9 全部按建议读法定稿。核实义务转 D2；U2 / U3 的采样结果若推翻读法，按 D5 条件补核回写并重跑 root。

| 编号 | 未决点 | 建议读法 | 裁决 |
|---|---|---|---|
| U1 | identity-bind 写入侧退役后，user 消息在重载路径上的 key 来源（dev-0.13.8 靠 `taiji.client-msg-id` custom entry，当前分支已删该写入：extensions/taiji/host-internals/src/msg-id-mapper.ts:14-18 亲核） | 恢复 dev-0.13.8 的 `taiji.client-msg-id` 写入（`git show dev-0.13.8:extensions/taiji/host-internals/src/msg-id-mapper.ts` 第 98～129 行：`writeMapping` / `flush` / 三个触发钩子，完整素材边界见「U1 写入恢复的配套」）：相对批准基线零新增；代价 = 每条带标记 user 消息一条 custom entry，与 dev-0.13.8 相同。不恢复的代价 = 重载后 user key 退回 entry id，skill 提示行锚定与投递回执的 clientUuid 匹配在重载后失效（读者清单待 D2，FL-21） | **宿主裁决（2026-12-01）：采纳建议。宿主补记（D2 环境簇实测）：当前分支 msg-id-mapper 已结构分化（pendingClientUuid 模块级 + identity-bind.takePendingClientUuid 消费、取标记语义取末个），恢复写入须结构适配而非按行区间回滚；取末个语义保持现行**。D2 落实（接口簇 V-15 / V-16 / V-38～V-40，环境簇 E-28）：恢复写入的完整形态见「U1 写入恢复的配套」 |
| U2 | 活跃路径核对的成本档位 | 每次快照装配前一次 `get_entries{since: 尾 entry id}`（序列化量与窗口无关）+ 尾读断链检测；不每拍调用。若 D2 采样 `getEntries()` 复制开销在万条会话上不可接受，改为只在 runtime 记录过导航之后取一次 | **宿主裁决（2026-12-01）：采纳建议**。D2 采样（前提簇 §1.2、接口簇 V-04）：万条会话 pi 侧两次线性扫合计 p50 0.3 ms / p99 1 ms，`getEntries()` 全量过滤复制 p50 0.069 ms / p99 0.153 ms，返回体恒 108 字节——读法维持，无需降为「导航后才取」；端到端往返由 F-N1 采样（INF-02） |
| U3 | 超字节阈值行的确认形态 | `message.entry_appended` 只带 `{ordinal, entryId, type}`，消费方经现有 history 窗口读取路径按序号取正文，不新增 RPC；阈值与 `session.history` 现有 `maxBytes` 的单行上限同量级，D2 采样后定 | **宿主裁决（2026-12-01）：采纳建议**。D2 定档（前提簇 §1.3 / §1.4）：`TAIL_READ_INLINE_MAX_BYTES = 256 KB`（三个真实会话里最小的不误伤不含图行的 2 的幂阈值；不含图行最大 233 KB 的 compaction；128 / 192 KB 会误伤 compaction / custom / system 行）；现状 `session.history` 没有单行上限（`HISTORY_BUDGET.MAX_BYTES = 640 KB` 是整窗预算：packages/shared/src/constants.ts:474-482；`pickWindowRange` 对首个 turn 豁免字节条件），原「与 `maxBytes` 单行上限同量级」表述撤销；超阈值行免摘要配对（PR-01，见尾读器步骤 3） |
| U4 | 重同步首屏延迟阈值 | 改造前用同场景采样 `session.history` reply 往返 p50 / p95 入库为 `baseline/resync-before.json`；改造后 p95 ≤ 基线 × 1.5；人工验收点保留 | **宿主裁决（2026-12-01）：采纳建议** |
| U5 | 性质测试与语义变异是否升 R1（CI 固定环节） | 升：进程内秒级资产，符合 TEST-STRATEGY「e2e 逐步单测化」；代价 = vitest 配置与 CI 作业各加一项 | **宿主裁决（2026-12-01）：采纳建议** |
| U6 | 现行 10 个真机场景的处置 | 就地改造，保留 e2e-map 登记号 E2E-CHATLOG-01～12〔宿主补记 2026-12-01：D2 环境簇实测该域共 12 条 rule，第 12 条是该域唯一 ci.runnable=true 条目，一并就地改造〕 与薄壳路径；新增场景另登记，不新建平行场景族 | **宿主裁决（2026-12-01）：采纳建议** |
| U7 | 运行配置的测试与类型检查范围 | `.tree-plant/chat-log-filelog.json` 的 testCommand / typecheckCommand 补 `@taiji/renderer`、`@taiji/mobile-renderer`、host-internals（评审 P1-3 的同类缺口，宿主在 root 前修正；运行配置自动在任务根内） | **宿主裁决（2026-12-01）：采纳建议**。已落地 2026-12-01（D2 环境簇 E-02 / E-08 / E-09）：renderer 包名实为 `@taiji/frontend`，运行配置已按实名补齐七包，runtime 范围含 `src/transport`；残余 = 每段 `tail -n 6` 在 runtime 分片看不到汇总行（仅观测性，不阻断） |
| U8 | 存量 `taijiMsgId` 字段 | 读侧忽略、不清理（清理需 runtime 写 pi 文件） | **宿主裁决（2026-12-01）：采纳建议** |
| U9 | `TAIJI_CHAT_LOG_DELTA_MODE` 的 legacy / both 档 | 保留至 filelog-verify 枝 F-P1 绿后删除 legacy 与 both（迁移对照期结束） | **宿主裁决（2026-12-01）：采纳建议**。已落地（filelog-verify, 2026-12-02）：`parseChatLogDeltaMode` / `ChatLogDeltaMode` / `deltaMode` 配置整体删除，`delta-batch-bus.isCoalescedDelta` 恒折算逐条 delta，`message.delta_batch` 是唯一出站形态 |

## 方案依赖的论据清单

D1 只登记不核实；D2 三簇已按「编号 / 论据 / 分类 / 证据 + 原文粘贴」核实，结论汇总见 `fact-check.md` §3，证据正文见 `fact-check.parts/{interfaces,environment,premises}.md`。「备注」列现为 D2 结论：「已核实（分册 §N）」= 论据成立；「复核一致」= D1 亲核与本簇重读相同；「虚构 / 推翻 / 勘误」= 论据与现状不符，设计已按 `fact-check.md` §4 处置。

| 编号 | 论据 | 拟核实手段 | 备注 |
|---|---|---|---|
| FL-01 | pi `message_end`：先发扩展事件，再发公开事件，之后才 `appendMessage` 分配 entry id（见 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:826-843【pi@1.8.0 复核，[i3]】） | 读 dist 粘贴原文 | 复核一致（前提 §2.2；1.8.0 下重读） |
| FL-02 | 落盘：首 flush 前缓冲、首次 `openSync(..., "wx")` 全量写、之后每 entry `appendFileSync`（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:823-844【pi@1.8.0 复核，[i3]】——`_persist` :823、首 flush `openSync(...,"wx")` :830、增量 `appendFileSync` :842） | 读 dist 粘贴原文 | 复核一致（前提 §2.2；1.8.0 下重读） |
| FL-03 | `_appendEntry` 先 `push` 再 `_persist`；`appendMessage` 内 `generateId(this.byId)` 分配 id、`parentId = this.leafId`（见 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:845-851 `_appendEntry`、`:868-877` `appendMessage`【pi@1.8.0 复核，[i3]】） | 读 dist 粘贴原文 | 复核一致（前提 §2.2；1.8.0 下重读） |
| FL-04 | `entry_appended` 发出点仅 5 处（`agent-session.js` 1.8.0 下为第 548 / 711 / 944 / 2923 / 2928 行，[i3] 复核），全为 custom 类 | grep `_emit({ type: "entry_appended"` | 复核一致（前提 §2.2；grep 结果与 D1 一致） |
| FL-05 | RPC 模式把公开事件写到 stdout（见 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:29-31 `output` 单点【pi@1.8.0 复核，[i3]】）；stdout 写入是异步 promise 链（见 node_modules/@earendil-works/pi-coding-agent/dist/core/output-guard.js:67-71，1.8.0 下行号不变） | 读 dist 粘贴原文 | 复核一致（前提 §2.2）；时序结论由「实现上的巧合」加强为「代码结构决定」（前提 §2.1 第 1 点）；runtime 进程实际观测到的先后未做运行期探针 → INF-01（接口 §3） |
| FL-06 | `message_update` 在出口被改写成纯增量（见 node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:16-27，1.8.0 下行号不变 [i3]） | 读 dist 粘贴原文 | 已核实（接口 §2 V-05；前提 §2.2 复核一致） |
| FL-07 | `get_entries`：先 `getEntries()` 再 `findIndex` 再 slice，返回 `{entries, leafId}`（见 node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:514-524【pi@1.8.0 复核，[i3]】） | 读 dist 粘贴原文；`getEntries()` 是否复制数组与万条会话开销 → 探针采样 | 已核实（接口 §2 V-04：形态 + 进程内成本探针；前提 §1.2：pi 侧内存成本）；端到端往返未量 → INF-02 |
| FL-08 | 带标签导航 = `branch(newLeafId)` + `appendLabelChange(targetId, label)`，label entry 的 `parentId` = 导航后的 leaf（见 node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3519-3532、 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1075 `appendLabelChange`【pi@1.8.0 复核，[i3]】）；无标签导航只改内存 leafId（基线事实 7） | 读 dist 粘贴原文；`session_tree` 是扩展事件、不进 stdout → tee 核对 | 已核实（接口 §2 V-11：导航结束只向扩展运行器发 `session_tree`，无 `_emit`；前提 §2.2；`navigateTree` 在 `isStreaming` 时抛错：node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3162-3164） |
| FL-09 | `_rewriteFile` 三处调用点（路径无效新建 / 旧版本迁移 / fork），均不在流式过程中（基线事实 8） | 读 dist 复核行号 | 已核实（接口 §2 V-25：调用 `:678` / `:723` / `:1283`，定义 `:754`；前提 §2.2） |
| FL-10 | stdout 帧的 `message` 与文件 entry 的 `message` 是同一对象引用，`JSON.stringify` 结果相同（内容摘要配对的前提） | 探针：faux 一轮，比较 stdout `message_end` 帧与文件行的 message JSON | 已核实，限定 role ∈ {user, assistant, toolResult, system}（接口 §2 V-01：静态断言 + 探针）；对 `custom_message` 不成立（接口 §2 V-02 虚构：文件行无 `message` 字段）；真实供应商消息体未取样 → INF-03 |
| FL-11 | event-adapter 注释登记「事件流顺序 ≡ entry 追加顺序」（见 packages/runtime/src/infra/pi/event-adapter.ts:1311）与「id 恒缺省」（`:1314`） | 读源码粘贴原文 | 已核实（接口 §2 V-26；前提 §2.2 复核一致）；源码注释「uuidv7」不准（entry id 是 `randomUUID().slice(0, 8)`：node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:23），本文写法无误 |
| FL-12 | `TurnIndexStore` 的续扫与残尾处理可复用为尾读器的行解析（见 packages/runtime/src/services/session/turn-index-store.ts:146、`:275`、`:317`） | 读源码；能否共用同一段行解析代码 | 已核实（接口 §2 V-27 行号；前提 §2.2 共用性 = 部分：`ensureFresh` 是 async 且带 sidecar 落盘，可共用扫描器的切行纯函数，不能共用入口）；抽同一段解析归实现枝 → INF-07 |
| FL-13 | `pickWindowRange` 按 limitTurns / maxBytes 选窗（见 packages/runtime/src/services/session/history-reader.ts:159） | 读源码粘贴原文 | 已核实（接口 §2 V-28；前提 §2.2 附限制：输入是 turn 索引 = 文件线性序 sidecar，导航后无现成选窗）→ PR-05 |
| FL-14 | `handleSessionHistory` 为 async，两个快照请求的 reply 可能乱序（见 packages/runtime/src/transport/session-message-handler.ts:838） | 读源码；乱序可达性探针 | 已核实（接口 §2 V-18 签名、V-19 乱序可达：连接层逐帧并发分发；前提 §2.2：新设计每次快照都有 await 段，乱序由规则 1 兜底） |
| FL-15 | `runStartupReattach` 在 WS listen 后并行启动（见 packages/runtime/src/index.ts:1896） | 读源码；复核 `resubscribeAll`（见 packages/core/src/coordination/subscription-state.ts:535）先于 reattach 完成的窗口 | 已核实（接口 §2 V-29：调用行 packages/runtime/src/index.ts:1896、`server.start()` `:1812`；前提 §2.2 附风险）；窗口本身 → INF-08，该窗口内 `get_entries` 失败的处置 → PR-06 |
| FL-16 | core 现行折叠入口 `applySnapshotTo` / `applyRecordAt`（见 packages/core/src/domain/chat/store.ts:537、`:781`）承载五规则、待缺缓冲、纪元分支 | 读源码列分支清单 | 勘误（接口 §2 V-21 / V-22）：`applySnapshotTo`（537-615）承载五规则 = 事实；「`applyRecordAt` 承载记录门控与纪元分支」= 虚构——门控与纪元分支在 `applyRecord`（716-778），`applyRecordAt`（781-785）只是派发 + 登记 + 推进；「待缺缓冲」已删除（见 packages/core/src/domain/chat/store-types.ts:51） |
| FL-17 | 入站缺口判定 `applySeqGap`（见 packages/core/src/coordination/route-inbound.ts:207）、`evalSeqGap`（见 packages/core/src/coordination/subscription-state.ts:227）、`subscribeSession`（`:327`）以总线 seq 为基线 | 读源码；对话事实改序号后逐函数的剩余职责 | 已核实（接口 §2 V-30 行号，第二参名为 `fromSeq`；前提 §2.2）；对话事实改序号后各函数的剩余职责清单未列（分册未覆盖） |
| FL-18 | `mergeBaselineWithLive` 生产代码零命中（仅 `packages/renderer/src/stores/btw-replay.ts` 注释与单测） | grep | 已核实（前提 §2.2：只命中 packages/renderer/src/stores/btw-replay.ts:7 注释与 `static-scan.mjs` 缺席检查探针自身） |
| FL-19 | packages/core/src/domain/chat/effects/finalized-rebuild.ts:136-140：规则 2 已退役，message_end 应用即终态 | 读源码粘贴原文 | 已核实（前提 §2.2：`:136-140` 注释「规则 2 退役」） |
| FL-20 | runtime 已 import core `apply-entry` 群（原运行 L10：packages/runtime/src/infra/pi/message-converter.ts:33） | 读源码 | 已核实（接口 §2 V-31：`:33` 类型引用；前提 §2.2：`:28-33` 值引用 `applyEntry` / `createInitialChatViewState` / `replayEntries`） |
| FL-21 | `buildClientUuidMap` 读 `taiji.client-msg-id` custom entry 与 `message.taijiMsgId` 两源；其读者清单（skill 提示行锚定、投递回执） | 读源码 + grep 读者 | 已核实（接口 §2 V-14：packages/runtime/src/infra/pi/entry-tree-builder.ts:89-106 / `:117-127`，`:133` 合并新字段优先；读者 = `backfillSegments` `:196-222`、 packages/runtime/src/services/session/revoke-orchestrator.ts:182-195、 packages/core/src/domain/chat/apply-entry.ts:775 no-op、登记类两处；前提 §2.2：读方 15 个非测试文件，U1 恢复后读侧零改动）；投递回执的匹配依据未核 |
| FL-22 | dev-0.13.8 的 msg-id-mapper 以 `pi.appendEntry("taiji.client-msg-id", …)` 写映射（`git show dev-0.13.8:extensions/taiji/host-internals/src/msg-id-mapper.ts` 第 98～117 行）；当前分支已删（见 extensions/taiji/host-internals/src/msg-id-mapper.ts:14-18） | `git show` + 读源码 | 已核实（接口 §2 V-12 / V-13；前提 §2.2）；「第 98～117 行」= 虚构（环境 §2 E-28：恢复素材边界 = 常量第 52 行、闭包状态第 61 / 63 行、置标志钩子第 85～95 行、`writeMapping` 第 98～110 行、`flush` 第 114～122 行、触发钩子第 126～129 行；当前分支已结构分化，不能逐行回滚） |
| FL-23 | `navigateTree` 的 taiji 调用点：`extensions/shared/session-path`、`extensions/universal/{plan,goal,smart-context,subagent-workflow}`、 extensions/taiji/host-internals/src/host-commands.ts:67、`packages/runtime/src/services/session/{revoke-orchestrator,message-dispatcher}.ts`、`packages/runtime/src/services/plugin-service/api/session-api.ts`、`packages/runtime/src/infra/pi/session-entry-mapper.ts` | 逐调用点读源码，枚举是否带标签 | 推翻（前提 §2.2 FL-23；接口 §2 V-08 虚构）：实际调用仅 1 处 extensions/taiji/host-internals/src/host-commands.ts:67，带标签 `taiji:revoked`；其余 11 处命中是注释；无标签调用点 0 处 → INF-10 |
| FL-24 | live 专任帧（`message.modelSwitch` / `message.compactionSummary` / `message.customStart` / `message.bashResult` 等）各自的派生行是否同时由某 entry 类型承载 | 逐帧核对消费点，定稿退役清单 | 已核实（接口 §2 V-32 产点与消费点枚举；前提 §2.2 清单可定稿：四帧，前两帧已走 `applyEntryFrame`）；逐帧与 `applyEntry` 产物的等价对照 → INF-09 |
| FL-25 | pi `entry_appended` 事件在 runtime 的现有职责 = 其它域失效信号 + chat 记录（`handleEntryAppended`）；chat 职责退役后其它域不受影响 | 读源码 | 已核实（接口 §2 V-33；前提 §2.2：`chat-log-entry` 职责退役后 `record-entry-appended` 与 trace 触发不受影响） |
| FL-26 | toolResult 确认与 `tool_call_end` 提示的消费次序与幂等由 `deliveredToolResultIds` 承接（原运行 U8：packages/core/src/domain/chat/apply-entry.ts:136-155） | 读源码 | 已核实（接口 §2 V-34 `:136` 字段、`:152` 初始化；前提 §2.2 `:130-134` 注释） |
| FL-27 | `Message` 类型字段全集与 live / replay 写点（原运行 L29，`packages/shared/src/message.ts`）；`Message.id` / `piEntryId` / `timestamp` 在确认路径的写点 | 读源码逐字段 | 已核实（接口 §2 V-35 关键字段行号 `:802` / `:803` / `:826` / `:926` / `:938`，重载路径 `id: baseId` packages/core/src/domain/chat/apply-entry-convert.ts:396；前提 §2.2 字段全集 `:802-948`，`durableKey` / `liveOnly` 随 `message.bind` 退役删除） |
| FL-28 | 现有 `InflightTracker` / `BlockTextTracker` 可承载在途三态与块全量体；随 `session-log/` 删除后的迁移落点 | 读源码 | 已核实（接口 §2 V-36；前提 §2.2 附迁移要求：`InflightTracker` 是 `session-log.ts` 第 172 行 的文件内 class、未导出，必须先抽到 `services/session/`；`BlockTextTracker` 在 packages/runtime/src/services/session/event-interpreter-block-tracker.ts:13，模块外）；`body.subscribe`（见 packages/runtime/src/transport/session-message-handler.ts:1288）依赖前者 |
| FL-29 | 重同步入口全集：桌面 `registerAuxiliaryRefresh`、mobile `App.vue` connected watch 直调、btw `btw-replay.ts`、撤回后 `useChat.ts` 刷新、LRU 重订阅、加载更早（原运行 L15～L18） | 读源码复核行号 | 部分核实（接口 §2 V-37：packages/renderer/src/composables/features/sidebar/useSidebar.ts:568 / `:573` / `:580` / `:587`、 packages/core/src/domain/session/use-session.ts:435 / `:374` / `:513`、 packages/mobile-renderer/src/App.vue:217-218、 packages/renderer/src/stores/btw-replay.ts:7 在场；前提 §2.2：「撤回后 `useChat.ts` 刷新」在 renderer 下无命中，路径待核）→ PR-09 |
| FL-30 | 两壳适配层 `ChatHydratePort.reconcileHistory` 的参数形态（三参 / 四参，F-2026-11-30-9）；改为单对象透传的接口形态 | 读源码 | 已核实（接口 §2 V-38：packages/core/src/domain/chat/store.ts:856 四参，`meta?` 可选；两壳调用 packages/core/src/domain/chat/useChat.ts:546-547、 packages/core/src/domain/session/use-session.ts:359-360 在 3 / 4 参间切换；前提 §2.2：两壳都是四参：packages/renderer/src/composables/features/sidebar/useSidebar.ts:184、 packages/mobile-renderer/src/shell/app-runtime.ts:267） |
| FL-31 | ADR-0201 的 `turnInFlight` 输入与 `TURN_IN_FLIGHT_STATUSES`（`packages/core/src/domain/chat/derive-status.ts`）在确认路径下不变 | 读源码 | 已核实（接口 §2 V-39：`:54` / `:61-62`；前提 §2.2 R-3：`:54-58` 原文；「唯一输入」措辞不准——`compacting` 时 `useTurnInFlight` 补读 `sessionPhase(sid).turn`：packages/renderer/src/composables/panel/useSessionActive.ts:81-85，不改源） |
| FL-32 | `occupancy` 状态主题的 turn 相位集合（原运行 L31：packages/runtime/src/services/message-bus/message-bus.ts:269-288） | 读源码 | 引用修正（接口 §2 V-40；前提 §2.2）：packages/runtime/src/services/message-bus/message-bus.ts:269-288 是注释块与 `STATE_TYPE_KEY_MAP` 登记（`:285` `'session.occupancy': 'occupancy'`），不是相位集合；相位类型在 packages/shared/src/protocol.ts:3094（`turn: SessionTurnPhase`），定义在 packages/shared/src/session-occupancy.ts:24 |
| FL-33 | `docs/pi-semantics.json` 条目格式 `{id, claim, piAnchor[], guard{type, test}, verifiedWith}` 与 `scripts/check-pi-semantics.mjs` 三段检查；探针落点 `packages/runtime/src/infra/pi/__tests__/pi-semantics-*.test.ts` | 读文件与脚本头注；读既有探针写法 | 已核实（前提 §2.2：101 条，首条形态一致，三段检查 = schema / 探针存在性 / 版本一致；既有探针 6 个） |
| FL-34 | 约束 C-state-21 / 22 / 23 / 24 / 25 / 26、C-data-30、C-data-12 的现行文本与执行方式 | 读 `docs/constraints.json` 逐条 | 已核实（前提 §2.2：八条在场，改写范围 21 / 23 / 24 / 30，22 / 25 / 26 不动，12 保留；环境 §2 E-29：四条原文留底，C-state-24 的 hook `check-chat-log-completeness.mjs` 与机器副本 `record-kinds.json` 须同步改写，C-data-30 末句「零 custom entry」与 U1 相反须同批改写） |
| FL-35 | 数据源登记 #99～#104（`docs/architecture/data-source-registry.md` 第 218～224 行） | 读文件 | 已核实（前提 §2.2 范围修正：#99（`turnInFlight`）与 #103（ADR-0206）内容不变，改写收窄为 #100 / #101（去纪元部分）/ #102 / #104；环境 §2 E-23：六条在 `:218-224`，行号一致） |
| FL-36 | e2e-map E2E-CHATLOG-01～12 的登记形态与 `ci.runnable` 标记 | 读 `docs/testing/e2e-map.json`；新增探针 / 薄壳的登记 | 已核实（前提 §2.2：12 条；环境 §2 E-16：10 条 L2.5 + 2 条 L1，第 12 条是该域唯一 `ci.runnable: true`；U6「01～11」漏第 12 条 = 虚构，宿主已补记） |
| FL-37 | verify-taiji 剧本 runner 契约（`node <scenario>.mjs`、退出码、verdict.json、summary.jsonl）与 faux 的 `TAIJI_FAUX_TPS` / `TAIJI_FAUX_TTFT_MS` 旋钮（原运行 L19） | 读 SKILL.md 与 fixture | 「`node <scenario>.mjs`」= 虚构（环境 §2 E-11：直跑 exit 0、零输出、零断言，假绿；可用形态 = 经 runner `scripts/run.mjs`、`--scenario` 旗标或 env）；其余已核实（环境 §2 E-12～E-19：退出码、verdict 落点、10 场景对应、备份 ref、faux 脚本与旋钮） |
| FL-38 | 现行 10 个场景实体与薄壳一一对应（`.agents/skills/verify-taiji/scenarios/chat-log-*.mjs` ↔ `e2e/chat-log/*.mjs`） | 读场景源码，列改造点 | 已核实（环境 §2 E-15：10 ↔ 10 ↔ 10 条 L2.5 rule；E-17：`refs/skills-snapshot` 含全部 10 个剧本且 blob 相同）；改造点清单见环境 §1 第 4 行「就地改造时与设计直接冲突的登记内容」 |
| FL-39 | `scripts/render-sampling/` 已扩展 longtask / LayerTree 采集；基线文件 `../chat-log/baseline/perf-before.json`、`gpu-before-dom.json` 在场 | `ls` + 读 lib | 未覆盖（前提 §5 留给环境簇，环境簇核实范围未含此项；仍为 D1 亲核 `ls`） |
| FL-40 | 运行配置 `.tree-plant/chat-log-filelog.json` 的 testCommand / typecheckCommand 只含 shared / core / runtime（4 目录）/ ui | 读配置 | 推翻（已过时，前提 §2.2 FL-40）：运行配置已含 renderer / mobile-renderer / host-internals——已落地 2026-12-01（宿主）；renderer 包名修正为 `@taiji/frontend`、runtime 范围含 `src/transport`（环境 §2 E-02 / E-05 / E-08 / E-09） |

亲核粘贴记录（D1 本次读过的行，供 D2 机械比对）：

- node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:826-843【pi@1.8.0 复核，[i3]】：`await this._emitExtensionEvent(event);` / `this._emit(event.type === "agent_end" ? { ...event, willRetry: … } : event);` / `if (event.type === "message_end") { let entryId; … entryId = this.sessionManager.appendMessage(event.message); }` / `if (entryId) this._entryIdsByMessage.set(event.message, entryId);`
- node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:823-844 / `:845-851` / `:868-877`【pi@1.8.0 复核，[i3]】：`if (!this.flushed) { if (!this._hasConversation()) return; const fd = openSync(this.sessionFile, "wx"); … } else { appendFileSync(this.sessionFile, \`${JSON.stringify(entry)}\n\`); }` / `_appendEntry(entry) { this.fileEntries.push(entry); this.byId.set(entry.id, entry); this.leafId = entry.id; this._persist(entry); }` / `appendMessage(message) { const entry = { type: "message", id: generateId(this.byId), parentId: this.leafId, timestamp: new Date().toISOString(), message }; this._appendEntry(entry); return entry.id; }`
- node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js:1075-1086【pi@1.8.0 复核，[i3]】：`appendLabelChange(targetId, label) { … const entry = { type: "label", id: generateId(this.byId), parentId: this.leafId, timestamp: new Date().toISOString(), targetId, label }; this._appendEntry(entry);`
- node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js:3519-3532【pi@1.8.0 复核，[i3]】：`else { this.sessionManager.branch(newLeafId); }` / `if (label && !summaryText) { this.sessionManager.appendLabelChange(targetId, label); }`
- node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-242【pi@1.8.0 复核，[i3]】：`unsubscribe = session.subscribe((event) => { output(toJsonEvent(event));`；`:514-524`：`let entries = sessionManager.getEntries(); if (command.since !== undefined) { const sinceIndex = entries.findIndex((e) => e.id === command.since); … entries = entries.slice(sinceIndex + 1); } return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });`
- node_modules/@earendil-works/pi-coding-agent/dist/modes/json-event.js:16-27（1.8.0 下行号不变 [i3]）：`if (event.type !== "message_update") { return event; } … return { type: "message_update", usage: event.message.usage, assistantMessageEvent: toJsonAssistantMessageEvent(event.assistantMessageEvent) };`
- node_modules/@earendil-works/pi-coding-agent/dist/core/output-guard.js:67-71：`rawStdoutWriteTail = rawStdoutWriteTail.then(() => writeRawStdoutChunk(text));`
- packages/runtime/src/infra/pi/event-adapter.ts:1311：` * 事件流顺序 ≡ entry 追加顺序——这是 live ≡ reload 的协议层依据（W5 实测）。`；`:1314`：` * - id 恒缺省：pi 在 emit **之后**才 appendMessage 分配 uuidv7 entry id，事件上拿不到。`
- packages/runtime/src/services/message-bus/message-bus.ts:540-541：`state.seqCounter += 1` / `message.seq = state.seqCounter`
- packages/core/src/domain/chat/effects/finalized-rebuild.ts:136-137：`// [chat-log T-a2] 规则 2 退役：status 按记录派生——message_end 应用即终态，与重放侧`
- packages/runtime/src/services/session/turn-index-store.ts:146：`async ensureFresh(sessionId: string, jsonlPath: string): Promise<TurnIndexSnapshot | null> {`；`:275`：`// 追加：从残尾起点（scannedOffset）续扫；结果只进内存不落盘（写入点全集①）`；`:317`：`* re-stat 相等 → 收敛（残尾稳态 scannedOffset < observedSize 合法保留）；更大 →`
- extensions/taiji/host-internals/src/host-commands.ts:67：`await ctx.navigateTree(entryId, { summarize: false, label: 'taiji:revoked' });`
- AGENTS.md:50：`**[MANDATORY] 不修改 pi 源码、不提 PR、不 fork**——pi 没有的能力由 taiji 自实现。`
- pi 实装版本：`node -e "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version"` → `1.0.0`

## 对已知架构类缺陷的构造性消除对照表

覆盖 `baseline/delivery-adversarial-review.md`（P1×6 / P2×11）与基线 §八登记的架构类缺陷。「构造性消除」= 产生该缺陷的机制在新设计中不存在；「验收补强」「流程」= 机制无关，靠 case 或流程处置。

| 编号 | 缺陷 | 现行成因 | 本设计的处置 | 类别 | case |
|---|---|---|---|---|---|
| P1-1 | 纪元记录先到，新纪元低水位快照被拒，新纪元记录全部丢弃 | 坐标是进程内计数器，重启归零；先到的纪元记录改了本地基线 | 无纪元、无独立翻转记录；快照接受条件三元比较且 instance 必变；快照在 reattach 完成前也能从文件切出 | 构造性消除 | F-T2, F-C10, F-C3 |
| 基线 §八 | 回合中切回双计（原始事故） | 快照与实时身份不同，靠 status 猜 | 文件里的 entry 在快照里（序号 ≤ W）；实时副本的确认序号 ≤ W 被丢弃；待确认层被快照整体替换 | 构造性消除 | F-T1, F-C1 |
| 基线 §八 | 序号缺口补拉后正文 `ABCABC` | 全量重建后旧增量仍能追加 | 偏移幂等 + 目标块已定稿即丢弃（沿用） | 构造性消除（沿用） | F-C2, F-P2 |
| 基线 §八 | 未知 key 的消息回退挂到末位 assistant | 有「末位回退」规则 | 规则 2 / 4 对未知 key 一律丢弃并警告；不存在回退规则 | 构造性消除 | F-C4, F-M1 |
| 基线 §八 | 懒种子窗口丢记录、空种子、命名管道阻塞、恢复路径不种子 | runtime 需要把文件复制进内存 | 没有种子，快照就是读文件 | 构造性消除 | F-C9, F-T2 |
| 基线 §八 | 快照抹掉提示行、变更集、在途工具 | 快照从不完整的日志折叠 | 快照四层一起给出，整体替换一次完成 | 构造性消除（沿用段落） | F-R3, F-C10 |
| 基线 §八 | `bind` 先于 `message_end` 到达要进缓冲 | 身份在回合末才可得 | 身份与序号在 `message_end` 的同一拍配对可得；`message.bind` 退役 | 构造性消除 | F-C5 |
| 基线 §八 | 用户正文可伪造标记控制身份 | 身份依赖写进文件正文的标记 | 不读消息体标记作身份；身份 = 文件行位置 + entry id | 构造性消除 | F-S1, F-I1 |
| 基线 §八 | `_recordSelection` 的 model_change 零记录、后台压缩零记录 | 副本只能记它观察到的事件 | 每拍尾读，任何落盘 entry 都进持久层，滞后 ≤ 1 拍；原「显式排除项」撤销 | 构造性消除 | F-R1 |
| 基线 §八 | 扣留批无界增长 | 与日志位置无关 | 沿用 ack 上限修复 | 沿用 | F-K1 |
| P1-2 | 变异证据虚高（语法错误击杀、变异探针自身） | 流程 | 语义变异：变异体先过 typecheck；每条规则至少一个变异体被杀；日志落 exec | 流程 | F-M1 |
| P1-3 | 结束检查漏三包 | 运行配置只含四包 | 运行配置补 renderer / mobile-renderer / host-internals（U7） | 流程 | U7 |
| P1-4 | R1 四族 custom_message 通知未覆盖 | faux 孙进程不可达 | 用 `entry_appended` fixture 注入三类不可达族（含 `display:false` 与 subagent-directive），断言确认序列含其序号与 entry id，切快照后仍可得 | 验收补强 | F-R1 |
| P1-5 | I1 侧栏超时 flake 被重跑掩盖 | 剧本用 `:has-text` 子串匹配 | 激活改 testid 或按 sid；失败时保留 dataDir 与 renderer 日志；连跑 3 次登记 | 流程 | F-I1（场景条款） |
| P1-6 | 绿 case 内 WITNESS 与过期登记 | 流程 | 绿 case 内禁止 WITNESS；`btw-replay.ts` 头注硬断言；`docs/todo/chat-log-restart-watermark-rebase.md` 落定案 | 流程 | F-C11, F-S1 |
| P2-2 | 静态扫描范围是手抄子集 | `TASK_ROOTS` 常量 | 范围由 `git diff --name-only <baseCommit>` 推导 | 构造性消除 | F-S1 |
| P2-3 | fixture 证据链（手写合成标 sanitized、修复前红未留证） | 流程 | 三个复现 fixture 文件化并标注「内联场景」；红→绿证据 = 主干出口记录。F-C1/F-C3 用原探针的替换前语义红；F-C2 的新探针依赖 trunk 后才有的 API，旧提交无法原样运行，改用旧 API 适配的语义等价探针在 `87911a3ff` 上复现 `ABCABC`，并明确记录不是原命令 | 流程 | F-C1, F-C2, F-C3 |
| P2-4 | 性能目标对账（P1 不测首屏延迟、后端 CPU 无 case） | 流程 | F-N1 加 `session.history` 往返采样与尾读耗时采样，基线文件入库 | 验收补强 | F-N1 |
| P2-5 | 性质测试不进 CI | 仅探针 | U5 建议升 R1 | 流程 | F-C4（U5） |
| P2-9 | `client.ack` / delta_batch 的 K1 语义未写明 | 文档 | api.md 写明 ack 水位取值源与被扣留批的出站次序 | 文档 | F-K1 |
| P2-10 | skill 提示行 DOM 面不可证 | 含标记文本无 clientUuid 锚 | F-R3 用不带标记的 prompt 走 `skill_missing` 分支补 DOM 断言 | 验收补强 | F-R3 |
| P2-1 / P2-6 / P2-7 / P2-8 / P2-11 | delivery.md undefined 行 / 验收修订无原因 / 发现去重计数 / dispose 超时 / finish 不写结束报告 | tree-plant 生成器与 verify-taiji 的技能问题 | 登记不处置（P2-8 在 verify-taiji 已知问题登记） | 流程 | — |

## 对 t1-rootcause 已知缺陷的重引入自查表

逐条自查新设计是否重新引入同类问题。

| 编号 | 原缺陷一句话 | 自查结论 | 依据 | case |
|---|---|---|---|---|
| F1 | T1 的 DOM 断言与回合折叠形态不符 | 不引入：场景沿用「折叠态 + 展开态两步」断言 | 验收口径与产品形态对齐 | F-T1 |
| F2 | 哨兵收集把 TurnRail 摘要与 bash 双元素当正文计 | 不引入：收集根 = `message-stream`，bash 容器级计数 | 同上 | F-T1 |
| F3 | skill 成功注入不产提示行，断言恒 0 | 不引入：覆盖面走 `skill_missing` 分支 | 同上 | F-R3 |
| F4 | 激活早于首次落盘 → 空种子永不补种、锚恒空 | 机制不存在：无种子；快照每次读文件到末尾，首条消息前文件不存在 → 空快照 + 在途层，下一拍尾读自然纳入 | 构造性消除 | F-C9, F-C1 |
| F5 | T2 杀 pi 的定位命中全部 pi 进程 | 不引入：沿用三锚定合取 | 场景条款 | F-T2 |
| F6 | 惰性恢复路径不种子，恢复窗口内记录被 no-op 门丢弃 | 机制不存在：无种子、无「未建日志即 no-op」门；提示记录在任意时刻追加 | 构造性消除 | F-T2, F-R3 |
| F7 | notice 不进快照折叠，整体替换即抹掉 | 不引入：快照 `notices` 段沿用，整体替换一次完成；提示记录按 key 幂等、不比较 seq | 沿用段落 | F-R3, F-T2 |
| F8 | T2 测的是已退役的自动重启 | 不引入：沿用现行契约（手动重试） | 场景条款 | F-T2 |
| F-2026-11-30-1 | legacy `text_delta` 无偏移锚，陈旧 delta 错落 | 不引入：偏移门沿用 | 交互层复用 | F-C2, F-P2 |
| F-2026-11-30-2 | 零块在飞消息快照不物化 | 不引入：在途「已知有」含零块占位（`message_start` 已开即物化） | 沿用 perf-batch 修复 | F-C10 |
| F-2026-11-30-3 | notice 记录 seq ≤ W 时快照后消失 | 不引入：提示记录层随快照整体替换，live 记录按 key 幂等 | 规则 5 | F-C4, F-R3 |
| F-2026-11-30-4 | `tool_call_end` 前切快照丢在飞工具行 | 不引入：在途工具随快照在途段带 hostKey | 沿用 | F-C8, F-C10 |
| F-2026-11-30-5 | 纪元先到低水位快照被拒（= P1-1） | 机制不存在：无纪元 | 规则 1 | F-C10, F-C3 |
| F-2026-11-30-6 | `btw-replay.ts` 头注写已退役函数 | 不引入：头注改为文件即日志语义并作硬断言 | 验收条款 | F-C11 |
| F-2026-11-30-7 | 诊断行计数按 callsite 分流、「前」侧未实现 | 不引入：诊断字段定死为 callsite / sessionId / watermark / pathVersion / leafEntryId / 确认数 / 在途数 / 提示数，逐字段断言 | 验收条款 | F-S4 |
| F-2026-11-30-8 | GPU 三项改动未落地 | 不引入：已落地，回归对照 | 复用 | F-G1, F-G2, F-G3 |
| F-2026-11-30-9 | 两壳适配层漏转 `meta`，TS 形参缺口不报错 | 不引入：快照 reply 以单对象透传（一个参数承载全部段落），不再有「第 N 参」 | 接口形态 | F-C11 |
| F-2026-11-30-10 | 种子排在恢复之后，epoch 记录落到 seq 15 | 机制不存在：无 seq 契约；watermark = 文件尾序号，与文件行数对拍 | 规则 1 | F-T2 |
| F-2026-11-30-11 | turn-stopped 提示行结构性不可达 | 不引入：守卫沿用（无 assistant 产出才放行） | 沿用 | F-R3 |
| F-2026-11-30-12 | 变更集卡重连后丢失 | 不引入：`fileChanges` 段沿用 | 沿用 | F-R3 |
| F-2026-11-30-13 | background-bash 在 subagent 标记环境不可达 | 不引入：环境守卫沿用 | 场景条款 | F-R3 |
| F-2026-11-30-14 | 剧本三处口径（重启收敛驱动 / fork 标签 / 停止面哨兵串台） | 不引入：口径沿用 | 场景条款 | F-T2, F-R3 |
| F-2026-11-30-15 | `message_end` 帧把 durableKey 写进 `key`，闭合簿记断裂 | 不引入：无 durableKey，`key` 只有一个含义（live key）；配对在 runtime 单点完成 | 坐标与身份表 | F-I1, F-C5 |
| F-2026-11-30-16 | model_select 路径的 model_change 零记录 | 机制不存在：尾读确认任何落盘 entry | 尾读器 | F-R1 |
| F-2026-11-30-17 | smart-context 后台压缩的 compaction 零记录 | 同上 | 尾读器 | F-R1 |

## 修订记录

本文尚未过 root（首次 root 待本次定稿后跑），本节登记 D2 三簇核实后的修订，不走 `--revision`。来源编号见「编号对照」；证据正文在 `fact-check.parts/`，合并稿在 `fact-check.md`。任务书条号 1～19 对应 D-01～D-19，其后为同一轮核实带出的附带修订。

| 序号 | 修订位置 | 修订内容 | 来源 |
|---|---|---|---|
| D-01（任务二 1） | 「runtime 的职责」尾读器步骤 1 与步骤 3「消息类行」 | 配对取值规则按类分两条：四 role 按文件行 `.message` 取摘要（stdout 侧取原始解析态消息体，不取外层 entry）；`custom_message` 文件行无 `message` 字段，按 `{customType, content}` 两侧分别取值 | 接口簇 V-01 / V-02 / V-03、C-04 |
| D-02（任务二 2） | 「层归属取舍」活跃路径核对行；R-2、R-11；状态转移表「无标签树导航后的首条追加」「无标签树导航、其后无追加」两行；「显式不做」无标签导航行；FL-23 | 删除「pi RPC 暴露的导航入口带标签」：RPC 无导航命令，导航只经扩展命令上下文 `ctx.navigateTree`（`label` 可选）；taiji 侧调用仅撤回一处且带 `taiji:revoked`，其余 11 处命中是注释；无标签导航当前不可达，尾读 `parentId` 断链检测维持必做（理由改为防未来扩展） | 接口簇 V-08 / V-09 / V-10 / V-11、INF-10；前提簇 FL-23；C-02 / C-03 |
| D-03（任务二 3） | 新增「U1 写入恢复的配套」四点；同步段 ④；「键别名表」；坐标表「实时消息 key」行；U1 行；树形拆分 filelog-verify 行与任务根扩注；`api.md` 对账表 user 气泡行 | 恢复 `taiji.client-msg-id` 写入的完整形态：重载路径 `Message.id = alias ?? clientUuidMap.get(entryId) ?? entryId`（映射值自带 `u-` 前缀，是新增写点，现状只回填 `content`）； packages/core/probes/chat-log/static-scan.mjs:259 / `:300` 两项零写入断言改为「仅允许该一条 custom entry 写入」；恢复素材边界按环境簇勘误 | 接口簇 V-15 / V-16 / V-38～V-41、INF-06、C-07；环境簇 E-28 |
| D-04（任务二 4） | 适用性表 ①；G2 机制；任务根扩注；树形拆分 filelog-retire 行 | `session-log/` 退役改「拆解退役」：先迁出 `InflightTracker`（→ `services/session/event-interpreter-inflight-tracker.ts`）与 `ChatLogDeltaMode` / `parseChatLogDeltaMode`（→ `services/message-bus/delta-batch-config.ts`），再删日志核心 | 接口簇 V-36 / V-44、C-05；前提簇 FL-28 |
| D-05（任务二 5） | 尾读器步骤 1 第三条、步骤 3「消息类行」与新增「bashExecution 行」「非消息类行」两条；§7 表 bash 行；协议表 `message.entry_appended` 行；`api.md` 帧表与对账表 bash 行 | `bash_execution` 不是 entry 类型，是 `type:"message"` + `message.role:"bashExecution"` 且不发 `message_end`：配对谓词限定「四 role + custom_message」，bashExecution 行只经尾读确认直接入持久层；非消息类行清单补 `usage` | 接口簇 I-06 / I-07 / V-41 / V-46、INF-04、C-08 |
| D-06（任务二 6） | 协议表「沿用」行；状态转移表新增 `notice.append` 行；`api.md` 命令表 `notice.append` 行 | `notice.append` reply 补 `sessionId`；「日志未建立」前置改写为「会话尾读状态已建立」，不满足即拒绝 + 错误 reply（错误码沿用现行） | 接口簇 V-42 / I-23 / I-46、C-09 |
| D-07（任务二 7） | 适用性表 ①；派生规则节末句；主干内容；FL-16；`api.md` 挂点表 core 投影折叠器行 | 删除清单去掉「待缺缓冲」（原运行 T-c 已删）；记录门控与纪元分支的位置改标 `applyRecord`（716-778），`applyRecordAt`（781-785）只是单条应用 | 接口簇 V-21 / V-22 / V-33、C-06；前提簇 FL-16 |
| D-08（任务二 8） | 「快照装配」整节重写（同步段 / 异步段 / 降级）；R-6；状态转移表「重连 · 路径变更」行与新增「良性竞争」「`get_entries` 失败」两行；runtime 重启段；非功能「尾读失败单一降级出口」行；协议表 `session.history` 行；`api.md` 存储节原子性行与挂点表两行 | 快照装配两段式：同步段尾读得 W 与 `inflight` / `pending` 并即时回复；异步段 `get_entries{since: 文件尾 entry id}` 核对 leafId——与文件尾同链（良性竞争）不动 `pathVersion`，不同链判导航、递增 n、丢前缀页、广播新快照；降级：`Entry not found` 退回最后一个 pi 已确认 entry id 重试一次，再失败或 RPC 失败 → 不做核对 + warn；消费方乱序免疫依据一句。口径说明见 `fact-check.md` §5 PR-03（「祖先」方向词按两段式改为「同链 / 不同链」） | 接口簇 V-19 / V-20 / V-45、INF-05；前提簇 PR-03 / PR-04 / PR-06、FL-14 |
| D-09（任务二 9） | 尾读器步骤 3 超阈值条；协议表两行；非功能「尾读开销预算」行；U3 行；`api.md` 配置表与 `ConfirmedEntry` | `TAIL_READ_INLINE_MAX_BYTES = 256 KB`；超阈值行确认帧只带 `{ordinal, entryId, type}`，正文经现有索引按需读；「p99 < 2 ms」补条件「超阈值行不进 `JSON.parse`」；撤销「与 `maxBytes` 单行上限同量级」表述 | 前提簇 §1.1 / §1.3 / §1.4 |
| D-10（任务二 10） | 尾读器步骤 3 超阈值条、步骤 4；状态转移表「超过字节阈值的行」行与新增「弱匹配不命中」行 | 超阈值行免摘要配对，按 role + 字节数量级与待确认队列头弱匹配；不匹配不告警、不触发整体快照 | 前提簇 PR-01、§1.4 |
| D-11（任务二 11） | 派生规则 5；协议表 `message.notice` 行；状态转移表新增「锚定消息尚未确认」行；`api.md` `NoticeRecord` | `afterOrdinal` 锚未知时取当前 W，提示记录挂到当前持久层尾部（显示顺序兜底） | 前提簇 PR-02 |
| D-12（任务二 12） | 「快照装配」异步段；状态转移表「无标签树导航、其后无追加」行与「加载更早 · pathVersion 变化」行；`api.md` 挂点表活跃路径核对行 | 导航后活跃路径变化走整体替换路径，窗口在 `parentId` 链上现算，不依赖 `pickWindowRange`；写明与「加载更早」前缀页按 pathVersion 丢弃的衔接 | 前提簇 PR-05、FL-13 |
| D-13（任务二 13） | 「显式不做」新增一行 | 重叠重启登记不立即做，重审触发写明 | 前提簇 PR-07 |
| D-14（任务二 14） | FL 表备注列 40 行；U1 / U2 / U3 / U7 行；§7 专任帧清单；编号对照表 | 论据清单状态回写：FL-23 改判（1 处带标签调用 + 11 处注释）、FL-40 已落地 2026-12-01、FL-16 勘误、FL-10 限定四 role、FL-22 / FL-37 虚构标注、FL-39 未覆盖，其余按三簇分类标注 | 三簇分册 §2 |
| D-15（任务二 15） | R-12；`api.md` 对账表引言 | 对账表口径统一 32 个数据行，基线「31 行」为误计 | 接口簇 V-17、C-01；前提簇 R-12 |
| D-16（任务二 16） | `api.md` 命令表 `notice.append` 行 | reply 补 `sessionId`；前置与错误码登记 | 接口簇 V-42、C-09 |
| D-17（任务二 17） | `api.md` 协议帧表 `message.entry_appended` 行与 `ConfirmedEntry` | 正常带 `entry`；超阈值行（> 256 KB）只带 `{ordinal, entryId, type}`，阈值常量名写上；`custom_message` 的 entry 形态按 `SessionEntry` 真实形态登记（无 `message` 字段） | 前提簇 §1.3；接口簇 I-05 / I-07 |
| D-18（任务二 18） | `api.md` 新增「entry 类型登记」表；帧表非消息类行清单；对账表 bash 行 | 12 种 type 对齐 node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.d.ts:128（联合 11 种 + `session` header）；`bash_execution` 表述改为 `message.role` 形态 | 接口簇 I-07 / V-41、C-08 |
| D-19（任务二 19） | `acceptance.md` F-N1 / F-C5 / F-I1 / F-R3 / F-C7 / F-S1 / F-R1 断言要点 | 同步受影响 case 的断言要点，不新增 case 编号 | 对应 D-03 / D-05 / D-08 / D-09 / D-10 / D-11 / D-12；接口簇 INF-03 / INF-04 / INF-06 |
| D-20（附带） | 状态转移表「尾读竞争」「文件领先」两行 | 半行用例改合成 fixture 口径（pi 1.0.0 下该交错对持久化角色不可达，规则 3 是防御路径）；文件领先触发面补工具秒回 / U1 custom 行 / `_appendCustomMessage` 三条常态路径 | 前提簇 §2.1 第 2～4 点 |
| D-21（附带） | 树形拆分 filelog-retire 行 | 数据源登记改写范围收窄为 #100 / #101 / #102 / #104（#99 / #103 内容不变）；完备性机检补机器副本与 hook 同步改写 | 前提簇 FL-34 / FL-35；环境簇 E-22 |
| D-22（附带） | 坐标表「日志身份」行；「文件改写识别」 | 首行是 `type:"session"` header，`id` = 会话 id，不是 entry；日志身份定义改为「文件首行 `id`」 | 接口簇 V-45 |
| D-23（宿主定稿裁决 2026-12-01） | api.md `session.history` 请求与 reply、确认帧行；design 显式不做表；F-R4 | V-43 处置：请求保留可选 `reason`、reply 保留可选 `noticeDiagnostics`（均现状沿用）；超阈值行正文路径闭合（不开单条 RPC，显式不做表登记）；INF-10 采纳（pi-semantics 第五条 + grep 探针，F-R4 五条） | 定稿代理提报的宿主过目项 1～4 |
| D-24（生长期宿主裁决 2026-12-01） | 「坐标与身份」总线序号段；协议表提示帧行；api.md 协议帧与出站约束 | 对话事实帧（`message.entry_appended` / `message.message_end` / `session.snapshot`）不占总线 seq、不进 ring；提示帧（`delta_batch` / `message_start` / `block_end` / `tool_call_*`）保留传输用 `seq?`，仅供 `client.ack` 与出站合并，core 对话规则不读 | 生长阶段 R-09：ack 合并需要传输序号，删除提示帧 seq 会破坏 ADR-0206；对话事实与传输簿记分轴 |
| D-25（生长期 D5 范围补核 2026-12-02） | 任务根与任务根扩注 | 增补 `packages/renderer/src/stores/chat.ts`、`packages/runtime/test/`、`packages/runtime/src/services/background-task/background-task-bundle.test.ts`、`.agents/skills/verify-taiji/`：分别承载序号缺口刷新端口接线、bundle 契约测试、空批次尾读触发契约、真机剧本与 runner 维护 | trunk 门禁范围核对发现必要文件在根外；F-T1/F-T2 场景与清理实体按设计维护在 workspace 级技能目录 |
| D-26（生长期证据裁决 2026-12-02） | P2-3 对照表；acceptance F-C2 | F-C2 替换前红改用旧 API 适配的语义等价探针：新探针所需 `subscribeSessionFromOrdinal` / `entries` 在旧提交不存在，原命令的 SyntaxError 不算语义红；适配探针在 `87911a3ff` 真实 core 上复现 `ABCABC`，当前 file-log 路径转绿 | mid-ds 证据审计：原日志为 harness 错误；旧探针为绿；语义等价探针在旧/当前 legacy 路径均红 |
| D-27（生长期竞态修复 2026-12-02） | core 派生规则 2；acceptance F-C4 | 确认序号 ≤ W 但持久层缺失且落在已加载窗口内时，按权威 entry 回填；只有窗口外低序号才丢弃。W 仍取最大值，持久层每序号至多一条 | F-T1 偶发缺 step4：低序号晚到被 `ordinal <= W` 静默丢弃；mid-ds 确定性探针复现 |
| D-28（生长期 runtime 审查修订 2026-12-02） | api.md `session.logDump`；acceptance F-C5/F-R4/F-N1 | `logDump.confirms` 改为文件物理行全集（含非活跃分支），`sinceOrdinal` 统一排他 `>`，超阈值省略 `entry`；路径变更只递增 `pathVersion.n` 并失效快照缓存，不清待确认/别名/提示记录，只有文件身份重启才清；尾读采样限定 stat/read/parse，不含发送与快照 | mid-ds runtime 审查 P1-2/P1-3/P1-4/P1-5/P1-9；F-R4 补非空 entry_appended 正例 |
| D-29（生长期 runtime 复核修订 2026-12-02） | acceptance F-C5/F-N1 | 显式 `session.history` 窗口是超阈值正文的独立按需读路径；tail tick、dump、subscribe、`session.snapshot` 推送与 leaf 重建不得解析超阈值行。identity 核对仅由显式 history/subscribe 请求触发，采样单独标记，不参与空闲事件拍 p99 | runtime 定向复核 P1-3/P1-4 两项 partial 的边界澄清 |
| D-30（生长期 core 复核修订 2026-12-02） | acceptance F-C7 | F-C7 追加真实 runtime cursor reply → core store 集成探针，不再只证明手工构造页 | mid-ds core 复核 P0：生产 cursor 页曾缺 pathVersion/ordinal；runtime 修复后补端到端断言 |
| D-31（生长期 verify 前置裁决 2026-12-02） | U1 写入恢复配套；acceptance F-I1 | live user key 由 runtime delivery 提交侧登记、按剥离标记后的内容摘要队列消费；重载 key 由 custom entry 提供。identity-bind 在 verify 先停写/停注册，文件删除留到 retire。摘要队列消费增加 [M4] 顺序捕获兜底：两级摘要未命中且空闲投递队头在途时按序弹出（busy/steer 退回摘要匹配现状；抛错/handled 终局回收队头）——pi `/skill:` 展开改写两侧文本必然失配的顺序解 | mid-ds verify 分析：删除 identity-bind 后 live user key 会出现 `m-` 退化，乐观气泡无法按 key 收口 |
| D-32（生长期 verify 范围补核 2026-12-02） | 任务根 | 增补 `packages/renderer/src/components/sidebar/SessionItem.vue`：为 F-I1 提供按 session id 激活的真实 DOM 选择器，替代 `:has-text` 子串匹配 | verify 真机场景 P1-5 需要稳定 sid 选择器；该文件是唯一生产挂点 |
| D-33（retire 枝范围补核 2026-12-02） | 任务根 | 增补 `docs/testing/zero-mock-pool.json`：session-log 目录与其测试文件删除后，零特征共享池登记表按 hook 强制重算（`check-zero-mock-pool.mjs --update`）——登记表是派生视图，但重算结果必须随删除同一提交落盘，故入根 | pre-commit「零特征共享池检查」在本枝删除 12 个测试文件后强制重算；改动文件不在根内即门禁红 |
| D-34（prune 收尾范围补核 2026-12-02） | 任务根 | 增补 `packages/runtime/src/interfaces.ts`：`ISessionService.sessionExists?` 可选成员挂点（[prune A1-3] 会话入口在场判定契约）；公共门面接口文件，成员不拆分迁根 | wave 2 落 A1-3 时写入根外文件未走扩注程序，F-S1「改动范围 ⊆ 任务根」红；按 static-scan 处置指引补登记 |
| D-35（finish 红项测试质量修订 2026-12-03） | acceptance F-N1 ①③；F-T1 / F-R3 / F-N1 / F-P4 真机剧本与 runner（workspace 级 verify-taiji，不入 git） | F-N1 预算判定改多轮形态并带负载成立条件，阈值 2 ms 与 × 1.5 不变：① 事件拍分两类判——常规拍按含图回合分 3 轮、各轮 p99 取轮间中位数 < 2 ms，超阈值拍（每次读图 1 拍、共 ≥ 3 拍）取中位数 < 2 ms；负载条件 = 采样窗口两端 5 分钟平均负载 < 逻辑核数，越线且负载条件成立才判红，越线但负载条件不成立记 uncovered（verdict degraded，不打 OK 标记）；③ `session.history` 往返 3 轮 × 24 次、各轮 p95 取轮间中位数 ≤ 基线 × 1.5，`resync-after.json` 的 `samplesMs` = 中位数所在轮，另存 `rounds` / `load`。「尾读开销预算」行的产品预算（每拍 p99 < 2 ms）不变，变的是验收侧的采样形态；基线文件 `baseline/resync-before.json` 保持单轮 24 次采样 | finish 复跑红项分析（`.run/tree-plant/chat-log-filelog/exec/test-quality-env-report.md`）：单轮 30 余样本的最近秩 p99 即最大值，一次 512 KB 读（f4 readMs 3.033 ms）或一次调度抖动即决定红绿；history 单轮 24 次里两个慢样本即越线（f5 p95 104 ms，当时 1 分钟负载 42～50 / 10 核） |
| D-36（branch-review round 2 实现偏差补记 2026-12-08） | 「U1 写入恢复的配套」1 / 4；U1 行 | extension 侧待落盘映射 = `registerMsgIdMapper` 闭包 FIFO 摘要队列（`pendingMappings`，32 条上限、惰性跳头清幽灵、均不命中按队列序绑定队头），`userEntryId` 取 `getEntries()` 对象身份反查（前提 = 事件 message 与持久化 entry.message 同一对象），仅无 `getEntries` 宿主退回 `getLeafId()` 代理；删除 dev-0.13.8 单槽 pendingClientUuid / writeMapping 与「userEntryId 取 getLeafId()」旧形态表述。与 D-31 runtime 侧 live user key 队列分工：本队列服务重载映射回填，D-31 服务 live `payload.key` | dev-merge branch-review round 2 dmg-r2-5；源码 `extensions/taiji/host-internals/src/msg-id-mapper.ts:61` / `:115-120` / `:125` / `:135-141` / `:149-217` |
