# 交付完成证明

- 终态：delivered
- root 基线 commit：32cde783ecc510ecdfd005d98a349b558b6d5f4f

## 实机 case 终态重跑（29 条，29 绿）

- ✓ T1（trunk）exit=0
- ✓ T2（trunk）exit=0
- ✓ C1（log-core）exit=0
- ✓ C2（log-core）exit=0
- ✓ C3（log-core）exit=0
- ✓ C4（log-core）exit=0
- ✓ C5（log-core）exit=0
- ✓ C6（log-core）exit=0
- ✓ C7（log-core）exit=0
- ✓ C8（log-core）exit=0
- ✓ C9（log-runtime）exit=0
- ✓ R1（log-runtime）exit=0
- ✓ R2（log-runtime）exit=0
- ✓ R3（resync-entries）exit=0
- ✓ I1（identity-bind）exit=0
- ✓ I2（identity-bind）exit=0
- ✓ I3（identity-bind）exit=0
- ✓ P1（perf-batch）exit=0
- ✓ P2（perf-batch）exit=0
- ✓ P4（perf-batch）exit=0
- ✓ S1（resync-entries）exit=0
- ✓ S2（resync-entries）exit=0
- ✓ S3（resync-entries）exit=0
- ✓ S4（resync-entries）exit=0
- ✓ S5（resync-entries）exit=0
- ✓ G1（gpu-compositor）exit=0
- ✓ G2（gpu-compositor）exit=0
- ✓ G3（gpu-compositor）exit=0
- ✓ K1（conflation-ack）exit=0

## 任务根与禁改清单核对

- conflation-ack：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- gpu-compositor：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- identity-bind：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- log-core：✓ 改动在任务根内
- log-runtime：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- perf-batch：✓ 改动在任务根内
- undefined：✗ 越界或未核：范围核对记录缺失
- resync-entries：✓ 改动在任务根内

## 验收修订

- 修订 12 次（每次因改验收表或设计文档重跑 root 时留痕）
- c57ff027 未注明
- c57ff027 宿主机械订正：A.md 三行 case 引用（P3 撤销）、虚构处置表列名避开「方案」、格式演进行按新机制改写并落到不迁移+代价出口
- 32cde783 chat-log 主干实现（T-a1..T-j）已全部入库，四文档随实现回写：空种子条款、notices/fileChanges 快照段、停止行守卫口径、fileChanges 段登记
- 32cde783 未注明
- 32cde783 未注明
- dc53c956 任务根补 docs/testing/domain-slices/ 与 scripts/check-cross-process-literals.mjs（identity-bind 枝的登记与契约面退役连带，既有域切片清单与跨进程字面量检查都是该枝的必然改动面）
- dc53c956 identity-bind 枝把 msg-id-mapper 的 custom entry 写入侧退役，fact-check L07 与挂点行的证据行号改为现状（:87/:89/:92/:73 + identity-bind.ts:55）
- 1e81c4e0 perf-batch 枝：任务根补 t1-rootcause 登记面，design/api 文档随 delta_batch 与 body.subscribe 落点回写
- f3a2063b --run
- f3a2063b --run
- f3a2063b --run
- f3a2063b --run

## 人工验收点（未执行，交用户核对）

- 正文流式逐帧可见（批处理下可跳字，不卡顿、不回退、不闪）——P1；人工验收点：对照改造前后采样截图（` docs/chat-log/baseline/perf-before.json` 与枝内 `perf-after.json`）与录屏，确认无视觉回退
- 过程卡窗口两侧渐隐视觉不变（`mask-image` 改覆盖层）——G1；人工验收点：对照 ` docs/chat-log/baseline/gpu-before-dom.json` 的截图基线逐像素核对渐隐区域
- mobile 壳动作通知行（六类）断线重连后仍在、不重复（经 `notice.append` 记录化）——人工验收点：mobile 壳断线重连后动作通知行仍在（本期无 mobile 真机 case，R2 静态对账覆盖其归类）

## 修剪发现摘要

- fixed 18 / refuted 0 / registered 1
- 不修 C5：真实录制 fixture 需新增录制/脱敏工具链并做合规审查，超出本波次

## 编号对照

- A1 = card-02 的修剪发现：订阅者存在但停止回报 ack 时，delta 扣留批逐条无界增长，权威记录已闭合也不回收这些提示。
- A2 = card-03 的修剪发现：compaction 拉取跨 epoch 后，不仅摘要续段迟到，配对的 smart-context message_end 也会恢复执行并写入新纪元；undefined→epoch 同样漏判。
- B1 = card-04 的修剪发现：user prompt 内可伪造 `<!--taiji:msg:u-…-->`：input 钩子取首个标记并剥离全部标记，导致 durableKey 由正文控制；重复伪造会产生同名 durableKey，第二条 bind 被拒绝。
- B2 = card-05 的修剪发现：`SessionLogSeeder` 只捕获扫描异常，折叠种子条目位于 try 外；合法 JSON 但畸形的 message 条目会让 seed Promise reject，违反“不抛/失败降级”契约并可中断恢复。
- B3 = card-05 的修剪发现：冷种子定位调用 `scanSessions({force:true})`，扫描器对 `.jsonl` 只按文件名收录并以 `statSync` 跟随符号链接，读取首行前无 `lstat/isFile` 检查；FIFO 占位会让 `readSeedEntries` 永久阻塞。
- B4 = card-06 的修剪发现：`notice.append` 对 text/details 无领域长度或累计上限，3 条 12MB notice 被日志全量驻留并使快照达 37.7MB；history/subscribe reply 超过 32MB 后被整体替换为 `payload_too_large`，会话历史不可读。
- B5 = card-06 的修剪发现：mobile `appendActionNotice` 仍直插 `chatStore.appendSystemNotice`，未调用设计承诺的 `notice.append`；快照整体替换会抹掉该行，R2 只解析文档表不扫源码，仍输出 `DISPLAY_SURFACE_OK`。
- B6 = card-06 的修剪发现：身份静态断言仍可被方括号/可选调用/导入常量绕过，且源码字符串可能误报；需 AST 识别真实调用。
- C1 = card-07 的修剪发现：默认 batch 模式下，delta_batch 只被广播给前端，runtime 的 InflightTracker 不处理该帧，导致切快照时已流式产出的正文在 inflight 中为空。
- C2 = card-07 的修剪发现：body.subscribe 的请求 key 在 transport 到合并器的路上被丢弃，订阅退化为 session+contentIndex；打开过一条思考卡后，后续同 index 的其他消息思考正文也会被发给该连接。
- C3 = card-07 的修剪发现：file_changes 被文档列为权威快照记录，但 AUTHORITATIVE_KINDS 不含它；turn_complete 后异步 ready 变更集的 seq 大于 W，snapshot.fileChanges 因此恒空，F-2026-11-30-12 的快照修复未闭合。
- C4 = card-07 的修剪发现：delta_batch 的 toolOutput/records 契约未实现：tool_call_update 仍是独立、带 seq 的 stream 帧，批帧类型也根本没有 toolOutput 字段。
- C5 = card-07 的修剪发现：C1 所称“真实帧”脱敏 fixture 没有真实录制或生成脚本，过程块结构由探针手写补齐，无法证明 fixture 与真实 pi 帧同构。
- C6 = card-07 的修剪发现：身份静态断言仍可被方括号/可选调用/导入常量绕过，且源码字符串可能误报；需 AST 识别真实调用。
- C7 = card-07 的修剪发现：批处理死接口删除不完整：UI thinking 链仍暴露并调用 unsubscribeBody，renderer 仍保留 no-op，sink/bus 注释仍描述已删除原语。
- C8 = card-08 的修剪发现：client.ack 按连接隔离后，生产 subscribe 不得把基线冒充 ack；从未实际 ack 的连接无滞后证据应直接收批，明确 ack 后才按自身水位扣留；无 body 订阅时所有连接必须收完整 delta（含 thinking）。
- C9 = card-08 的修剪发现：SessionLogSeeder 的 in-flight join 只以 sessionId 为键、忽略 flip 原因；惰性无 flip 种子若先启动，会吞掉并发的 runtime-restart 翻转，导致新进程不产 epoch 记录/广播。
- B7 = card-06 的修剪发现：notice.append 在目标 session 无 SessionLog 时仍 publish 并回复成功，mobile 据此乐观投影，随后快照替换抹掉提示。
- B8 = card-06 的修剪发现：completeness 的 appendSystemNotice/liveOnly 正则扫描可被别名、方括号、可选调用与常量 true 绕过，字符串字面量还会误报。

## git status 快照（clean=true）

- 工作区清洁，无未提交/未忽略文件（本文件由终裁生成，入库提交见提交记录）
