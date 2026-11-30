# API 文档（交付物自身的对外接口）

与外部接口核实表（fact-check.md）无冲突：这里写「我们提供什么」，那里写「宿主给我们的东西长什么样、依据在哪」。

## 命令

- `node scripts/verify-quota-call-refresh.mjs <scenario>` —— 真机验收探针。scenario 取值：`main-path` / `main-path-disabled-provider` / `engine-path` / `engine-attribution` / `threshold-transition` / `threshold-persistence` / `replay-dedup` / `aggregation-skip` / `engine-hot-switch-attribution` / `concurrent-dedup` / `threshold-file-edit`。每个 scenario 自建 mock-http 隔离实例（`createInstance({ llm })`）、doctor 就绪判定、驱动、断言（mock 端点计数 / CDP DOM / 磁盘 / RPC 回读）、dispose 自毁；退出码 0 = 通过，非 0 = 失败并打印期望 vs 实际。装配三步（skill 库不提供，探针自建）：
  - quota 计数端点不搭在 mock LLM server 上（`createMockLlm` 只服务 `/chat/completions`，余者 404）——探针自建第三个 HTTP 面（node:http，`/quota/a`、`/quota/b`、`/quota/c` 分路径计数）；
  - 多 provider 非 skill 库开箱能力（`ensureLlm` 只写一个 provider）——探针 launch 后、session.create 前二次写 `models.json` + `settings.json` `enabledModels` + `subagents/config.json` `engineDefaults`；
  - fetcher 配置注入 = 预置 `<dataDir>/remote-config/quota-fetchers.json`（envelope `{version:1, checkedAt:<近期>, data:{version:1, fetchers:{…}}}`；mockllm 场景 `auth:['api-key']` + `credential:'bearer'`；guard 要求 label/auth/credential/requests/windows 俱全），依赖 4h 节流窗避免远程覆盖；缓存被判陈旧则远程真实配置覆盖、自定义 fetcher 消失 → quota 显式失败（写入排障注释）。
- `node scripts/check-quota-call-refresh-static.mjs` —— 阴性静态扫描：runtime 无新增帧类型、protocol 仅 additive 可选字段、禁改路径（`extensions/`、`e2e/`）零改动。退出码 0 = 通过。

## 工具

不适用：本任务不注册模型可调用工具（pi extension 零改动，见 design.md 禁改路径）。

## 配置

- RPC 三件套（照 `config.terminalConfig` 范式）：
  - `config.getQuotaCallRefresh` —— reply 即 `config.quotaCallRefresh` payload；
  - `config.setQuotaCallRefresh` —— 入参同 payload 的 `config` 段；成功 reply 同 payload 并 broadcast 多窗同步；`sendInitialState` 携带（重连即拉新值）。
  - `config.quotaCallRefresh` payload = `{ config: { threshold: number }; corrupted?: boolean }`。`corrupted` 仅在读取时文件损坏/越界的场景为 true（配置值此时为缺省值）。
- 配置文件：`<configDir>/quota-call-refresh.json`（独立文件，不复用 config.json），内容 `{"threshold": 50}`（2 空格缩进）。`threshold` 为正整数，范围 1–10000，越界拒写（返回 `ok:false` + error，不落盘）。
- 缺省值：`QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT = 50`（shared 导出常量，renderer store 未加载时的回落值）。
- 生效方式：读时检查——renderer 连接建立时经 lifecycle 常驻订阅拉取；`set` 成功后 broadcast 同 payload；外部手改文件不热生效（无 watcher），renderer 重连/重载后拉新值（简化实现 + 代价，同 terminal 范式）。
- 设置页入口：UsagePage「额度刷新阈值」数字输入（`v-model` 绑 settings store，写路径走 `config.setQuotaCallRefresh`）；i18n key 落 `settings.usage.*`（zh-CN / en-US 双侧）。

## 存储

- 阈值配置：`<configDir>/quota-call-refresh.json`；JSON 格式；原子写（唯一 tmp 后缀 + rename，照 terminal-config-helper）；损坏行为 = 读回落缺省 50 并置 `corrupted:true`（不覆盖用户文件，下次 `set` 即修复）。
- 计数器与去重集合：renderer 内存态，不落盘。模块级 `Map<providerId, number>`（距上次刷新计数）+ 按会话分区的有界集合（每会话 1024 条 FIFO 淘汰——≥ ring 容量 1000，单会话回放量内不淘汰；跨会话不互挤）。进程重载/HMR 清零，由挂载首查兜底。
- 引擎侧 stamp：`pi-subagent-cli` 进程内 per-record 生效模型 stamp（`provider/id` 字符串；缺席 = undefined），三个来源——① spawn 期播种（派发 `params.model` 经三层解析恒有值，请求发出前即 stamp，覆盖「get_state 应答前就有帧出」的窗口）；② get_state 握手播种（握手结果 `.then` + identity 同步监听路径双写，取先生效者）；③ setModel 回读更新（仅 switched 结局）——不落盘（引擎进程生命周期内有效）。
- 阈值读侧兜底（D4-4 补记）：renderer `readThreshold` 与 runtime `isValidThreshold` 同谓词——非整数 / 越界（1–10000 外）/ store 未加载（null）一律回落缺省 50，不会退化成「每个计数事件都触发」或「永不触发」。
- 配置读侧非常规文件拒读（D4-4 补记）：`statSync().isFile()` 判定，FIFO / 目录 / 设备等非常规形态按 corrupted 处理（readFileSync 直读 FIFO 会无限阻塞，无超时读）；symlink → 常规文件按目标内容读（stat 跟随链接）。
- wire `m` 字段长度上界（D4-4 补记）：runtime `RAW_MIRROR_MODEL_MAX_LEN = 256`——超长 / 非字符串 / 无 `/` 段一律视为缺席，不可信输入的无界字符串不随帧透传。

## 挂点

| 挂点 | 职责边界 | 降级行为 |
|---|---|---|
| core ROUTE_TABLE `message.message_end`（新条目） | payloadGuard = `entry.type==='message' && entry.message?.role==='assistant'`；sessionEffect 调 `effects.onAssistantMessageEnd?.(sid, payload)`。只加 effect，不改分发（dispatchSession 照常，存量订阅者零影响） | 坏形状帧跳过 effect、dispatch 照常（跳过型检查，对齐 `session.subagents` 条目） |
| core ROUTE_TABLE `session.subagentEntriesAppended`（既有条目扩展） | sessionEffect 增传第 4 参 `model?: string` 给 `effects.onSubagentEntries` | `model` 缺席 = 旧形态帧，消费方逐字段兼容 |
| `InboundEffects.onAssistantMessageEnd`（core 新成员） | 通用 effect 契约，renderer 注册实现 | undefined 跳过（IF2 全可选） |
| renderer `useMessageEffects` 接线 | `onAssistantMessageEnd` → `monitor.recordProviderCall(sid, messageId)`；`handleSubagentEntries` 内并行调 `monitor.recordEngineCall(sid, subagentId, model, entries)` | monitor 内部全部跳过型过滤，不抛错（帧处理链不被计数逻辑打断） |
| monitor 入口 `recordProviderCall(sessionId, messageId?)` | messageId 去重（缺席帧按「无可去重键」处理——interpreter 未持有 currentMessageId 时帧不带 messageId（附加点 packages/runtime/src/services/session/event-interpreter.ts:812-817）；连续缺席帧共享同键 `${sid}:undefined`，自第 2 帧起全部被拦（少计 N-1，方向安全；生产缺席帧可达性≈0））→ live state modelId 取 provider 段 → quota.enabled 过滤 → 计数 + 阈值判定 → 触发 | 任一环节不满足即静默跳过（少计方向安全） |
| monitor 入口 `recordEngineCall(rootSessionId, subagentId, model, entries)` | 数 entries 中 assistant message 条数 → model 取 provider 段（缺席/非法跳过）→ 同一 Map 与阈值判定 | 同上；无需去重（该帧无回放） |
| `fetchProviderQuota(providerId)`（useQuotaQuery 模块级导出） | hover 与计数触发共用的唯一执行体：markPending → allSettled[getCached, fetchQuota] → 分流写 store → unauthorized 续链表 → unmarkPending | 失败写 store error（保留旧 data）；pending 复用；10s 节流读缓存 |
| settings lifecycle 订阅 `config.quotaCallRefresh` | 常驻订阅（不随设置页卸载失效）→ settings store `quotaCallRefresh` 字段；monitor 每次计数事件现读阈值 | store 未加载（null）时回落常量 50 |
| 引擎 raw-mirror 帧 `m?: string` | 每帧带 per-record stamp 当前值；stamp 播种双写——spawn 握手结果 `.then` + identity 同步监听路径（后者不依赖 sessionFile 在手，取先生效者）；setModel 回读更新：仅 switched 结局（get_state 回读到手）更新 stamp，not-active（子进程已死，writer 随 run 结束 dispose）与 readback-failed（生效值未知）保持 last-known，不虚构生效值 | `m` 缺席/非法 = 旧形态帧，runtime 侧容错透传（记 last-seen，无则帧不带 model） |
| runtime `SubagentMirrorHub` / `SubagentTee` | mirror 解析 wire 帧容错取 `m` 并记 per-record last-seen model；tee 经 opts `getModel` thunk 读，publish payload 加 `model?` | 解析失败按既有单事件隔离（丢本事件不断链）；无 model 时帧不带该字段 |
