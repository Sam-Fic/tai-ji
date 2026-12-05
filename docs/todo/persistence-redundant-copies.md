# 持久化冗余副本收口：segments 并入 JSONL / outbox 压缩 / pi 日志信封化（P-09-1 / P-09-2）

状态：roadmap 立项建议（持久化单源架构分析 2026-12-01，`.run/tree-plant/edit-resend/persistence-analysis/analysis.md`；本交付维持 P-09-1 / P-09-2 登记，不在 edit-resend 内修——方案 A 落地后失败稿孤儿从结构上消失，此前治理代码都是即将删除的代码）

来源：fix-edit-resend-context 修剪轮发现 P-09-1（富消息编辑稿 sidecar 投递前落盘、失败成孤儿）与 P-09-2（编辑稿原文三处落盘）。

要点（分析订正了两个早期认知）：
- segments.json **本来就是一 session 一个文件**（`ext-sessions/<sid>/attachments/segments.json`，`attachment-store.ts:138-161`）——孤儿是文件内条目，不是多个文件。
- 用户方案 a（segments 进 session JSONL 自定义 entry）可行且 taiji 已在用同一机制（`taiji.client-msg-id` 映射 entry 即扩展经 `pi.appendEntry` 写入，`msg-id-mapper.ts:104-107`）。**载体必须是 `type:"custom"` entry**——`custom_message` 会被 pi `convertToLlm` 转 user 消息送模型（`core/messages.js:89-96`），`display:false` 只管终端显示。
- 富消息 segments 实际落**四处**（session JSONL / segments.json / outbox 全文 / outbox meta），比「三副本」多 outbox meta。
- 实测量级：pi stdout 日志 97–99% 字节是 `get_entries` 读响应正文（样本 213.8MB 中 212MB 来自 8 条响应）；outbox 最大样本 92% 是已 ack 条目全文无读取方。
- 目标形态三件（互相独立）：A. segments 并入 JSONL（prompt 内 u- 标记后独立注释标记承载 + input hook 提取剥离 + client-msg-id data 加 segments 可选字段；删 `session.writeSegments` RPC/写入器/读取器；旧会话 segments.json 只读兜底）；B. outbox「未送达留全文、终局只留 id」（压缩时机 = 启动加载与会话 dispose，无定时器；需修订 ADR-0074「不实现清理通道」一句）；C. pi 日志读响应只留信封 `{type, id, command, bytes}`（改 logger「逐行原样写」头注释约定）。
- 开工前置风险：msg-id-mapper 待处理槽是单变量 `pendingClientUuid`（`msg-id-mapper.ts:61`），pi 忙时两消息先后入队后条覆盖前条——源码走读结论未跑探针，方案 A 开工前必须先验证并改按 uuid 键控。
- 附带发现：树内 `ext-sessions/<sid>/logs/pi-*.jsonl` 不在诊断包收集范围（`export-diagnostic-bundle.ts:265,287` 只扫全局 logs）。

验收要点（若立项）：富消息编辑投递失败后 segments.json 零新增条目；重开富消息渲染不回退；pi 日志单轮会话体积从百 MB 级降到 KB 级（读响应信封化后）。
