// 消息域整体重构：层级、任务根、禁改路径、设计锁定文件（tree-plant 7.0 唯一权威源）。
// 层序 = 执行顺序（L0 契约骨架 → L7 集成收尾）；同层并发；每节点一个可派发任务。
// 目标与排除项来自 run/evidence/design-decisions.md（宿主定稿）；用户原话锚点见 sourceRefs。

export const layers = [
  // ── L0 契约骨架（设计锁定，实现期不改） ──────────────────────────────
  [
    {
      id: "l0-identity-contract",
      goal: "定消息身份契约：shared 单形态 marker 构造/提取/剥离（含 legacy 只读）与 isMessageId 形态校验",
      writes: ["packages/shared/src/message-identity.ts"],
      sourceRefs: ["intent-07", "intent-11", "intent-17"],
    },
    {
      id: "l0-outbox-contract",
      goal: "定 outbox 契约：OutboxMessage/OutboxState 形状、存储端口与纯函数（upsertPending/markDeliveredSlot/takeStartupPlan）",
      writes: ["packages/session-delivery/src/outbox.ts"],
      sourceRefs: ["intent-07", "intent-17", "intent-20"],
    },
  ],
  // ── L1 身份与读取链 ─────────────────────────────────────────────────
  [
    {
      id: "l1-shared-identity",
      goal: "承接 l0-identity-contract：shared 单源 marker 落地（message.ts/index.ts 改导出、revoke-restore 单一剥离函数、message-metadata 主键 messageId 并保留旧键只读兼容）",
      writes: [
        "packages/shared/src/message.ts",
        "packages/shared/src/index.ts",
        "packages/shared/src/revoke-restore.ts",
        "packages/shared/src/message-metadata.ts",
      ],
      sourceRefs: ["intent-07", "intent-11", "intent-19"],
    },
    {
      id: "l1-host-internals-filter",
      goal: "承接 l0-identity-contract：host-internals 删 msg-id-mapper 换 context 钩子过滤 marker，quota-watch 窄镜像与 extension-protocol 契约同步",
      writes: [
        "extensions/taiji/host-internals/**",
        "extensions/universal/provider-aggregation/src/quota-watch/command.ts",
        "packages/extension-protocol/src/contracts/**",
        "packages/extension-protocol/src/system-notices/registry.ts",
        "packages/core/probes/chat-log/**",
      ],
      sourceRefs: ["intent-11", "intent-19"],
    },
    {
      id: "l1-deletion-ledger",
      goal: "承接 l0-identity-contract：L1 删除台账（已删除文件的范围认领与删除语义登记：user-key-registry、reattach-delivery-trigger、msg-id-mapper 及其测试与契约衍生文件）",
      resources: ["deletion-ledger"],
      sourceRefs: ["intent-19"],
    },
    {
      id: "l1-concurrent-changeset-ledger",
      goal: "承接 l0-outbox-contract：并发会话 changeset 草稿与 pi-protocol/state-marker/container-navigation 的范围认领与观察（同文件双方改动整体提交纪律的载体节点，不实现只登记）",
      resources: ["deletion-ledger"],
      sourceRefs: ["intent-20"],
    },
    {
      id: "l1-runtime-identity-readchain",
      goal: "承接 l0-identity-contract 与 l0-outbox-contract：runtime 身份读取链——event-interpreter live key 改 marker 提取、skill-notice 锚、session-tree-snapshot 单通道、entry-tree-builder/tail-reader 身份索引清理、删 user-key-registry 与 reattach 包装",
      writes: [
        "packages/runtime/src/services/session/event-interpreter.ts",
        "packages/runtime/src/services/session/user-key-registry.ts",
        "packages/runtime/src/services/session/reattach-delivery-trigger.ts",
        "packages/runtime/src/services/session/skill-notice-publisher.ts",
        "packages/runtime/src/services/session/session-tree-snapshot.ts",
        "packages/runtime/src/services/session/session-pi-entries.ts",
        "packages/runtime/src/infra/pi/entry-tree-builder.ts",
        "packages/runtime/src/services/session/tail-reader-file.ts",
        "packages/runtime/src/services/session/tail-reader-file-index.ts",
        "packages/runtime/src/services/session/tail-reader-snapshot.ts",
        "packages/runtime/src/services/ports/session.ts",
        "packages/runtime/src/infra/pi/session-store.ts",
        "packages/runtime/src/__tests__/services/**",
        "packages/runtime/src/services/session/__tests__/tail-reader-*.test.ts",
        "packages/runtime/src/__tests__/infra/pi/entry-tree-builder.test.ts",
        "packages/runtime/src/services/session/__tests__/message-dispatcher.test.ts",
        "packages/runtime/src/services/session/__tests__/session-tree-snapshot.test.ts",
        "packages/runtime/src/services/session/__tests__/session-projection-bundle.test.ts",
        "packages/runtime/src/infra/pi/__tests__/pi-semantics-bundle-1.test.ts",
      ],
      sourceRefs: ["intent-07", "intent-17", "intent-19"],
    },
  ],
  // ── L2 存储与内核 ───────────────────────────────────────────────────
  [
    {
      id: "l2-outbox-store",
      goal: "承接 l0-outbox-contract 与 l1-runtime-identity-readchain：outbox 存储（每 session outbox.json 原子写）与单槽启动校验接线（takeStartupPlan）",
      writes: [
        "packages/runtime/src/services/session/outbox-store.ts",
        "packages/runtime/src/services/session/outbox-*.ts",
      ],
      sourceRefs: ["intent-07", "intent-17", "intent-20"],
    },
    {
      id: "l2-session-delivery-kernel",
      goal: "承接 l1-shared-identity 与 l0-outbox-contract：session-delivery 内核收敛（删合批/五态/磁盘行族/corrupt-quarantine，导出 outbox 契约）",
      writes: [
        "packages/session-delivery/src/**",
        "packages/session-delivery/tests/**",
        "packages/session-delivery/tsup.config.ts",
        "packages/session-delivery/package.json",
        "packages/session-delivery/README.md",
      ],
      sourceRefs: ["intent-17", "intent-19", "intent-20"],
    },
    {
      id: "l2-consumer-adapt",
      goal: "承接 l1-runtime-identity-readchain 与 l1-host-internals-filter 与 l1-deletion-ledger 与 l1-concurrent-changeset-ledger：消费面适配（message-dispatcher 去 userKeyRegistry、subagent-workflow chat store/count、subagent-core 结构镜像）",
      writes: [
        "packages/runtime/src/services/session/message-dispatcher.ts",
        "extensions/universal/subagent-workflow/src/chat-delivery-store.ts",
        "extensions/universal/subagent-workflow/src/delivery-records-count.ts",
        "extensions/universal/subagent-workflow/src/session-lifecycle.ts",
        "packages/subagent-core/src/execution/service/chat-delivery-queue.ts",
        "packages/subagent-core/src/execution/service/service-bootstrap.ts",
        "packages/subagent-core/src/core/notify-ports.ts",
      ],
      sourceRefs: ["intent-19", "intent-20"],
    },
  ],
  // ── L3 runtime 投递主链 ─────────────────────────────────────────────
  [
    {
      id: "l3-registry-rewrite",
      goal: "承接 l2-outbox-store 与 l2-session-delivery-kernel：session-delivery-registry 重写（outbox + message_end delivered + 单槽 + 压缩瞬态，删 reconcile/replay/200ms/holdEdgeTick/平行表）；同 id 重发/重试前按 messageId 查 pi entries 判重（幂等，新 id 即新消息）；输入/失败/瞬态穷举与伪造标记只认在册 id，以 lifecycle 穷举表为验收锚",
      writes: ["packages/runtime/src/services/session/session-delivery-registry.ts"],
      sourceRefs: ["intent-01", "intent-09", "intent-13", "intent-17", "intent-19", "intent-20"],
    },
    {
      id: "l3-dispatcher-transport",
      goal: "承接 l2-consumer-adapt 与 l2-session-delivery-kernel：message-dispatcher 命令短路/提示模板展开/segments 直写、session-message-handler 6 RPC 与 transport 帧映射（输入情况穷举与失败重试穷举以 lifecycle 穷举表为验收锚）",
      writes: [
        "packages/runtime/src/services/session/message-dispatcher.ts",
        "packages/runtime/src/services/session/prompt-template*.ts",
        "packages/runtime/src/services/session/skill-injector.ts",
        "packages/runtime/src/transport/session-message-handler.ts",
        "packages/runtime/src/transport/session-delivery-topic.ts",
        "packages/runtime/src/transport/session-manager-query-helpers.ts",
      ],
      sourceRefs: ["intent-11", "intent-17", "intent-20"],
    },
    {
      id: "l3-edit-revoke-simplify",
      goal: "承接 l2-session-delivery-kernel：edit/revoke/leaf-verify 简化（删盘面尾读验证、8 跳回溯、合流撤销收回）",
      writes: [
        "packages/runtime/src/services/session/edit-resend-orchestrator.ts",
        "packages/runtime/src/services/session/revoke-orchestrator.ts",
        "packages/runtime/src/services/session/session-leaf-verify.ts",
        "packages/runtime/src/services/session/message-manage-service.ts",
      ],
      sourceRefs: ["intent-19", "intent-20"],
    },
    {
      id: "l3-startup-wiring",
      goal: "承接 l2-outbox-store：启动/attach 接线（runtime index 装配 outbox 存储与 takeStartupPlan 单槽校验、session-service 接线、删除 reattach reconcile 调用）",
      writes: [
        "packages/runtime/src/index.ts",
        "packages/runtime/src/services/session/session-service.ts",
      ],
      sourceRefs: ["intent-17", "intent-20"],
    },
  ],
  // ── L4 renderer / core / mobile ─────────────────────────────────────
  [
    {
      id: "l4-protocol-transport",
      goal: "承接 l3-edit-revoke-simplify 与 l3-dispatcher-transport：协议 DTO clientUuid→messageId、core transport/mock、useChat 提交链（runtime messageId、删 u- 发号器/writeSegments/handled targets）",
      writes: [
        "packages/shared/src/protocol.ts",
        "packages/core/src/domain/chat/useChat.ts",
        "packages/core/src/domain/chat/api-port.ts",
        "packages/core/src/domain/chat/use-chat-types.ts",
        "packages/core/src/domain/chat/message-client-uuid.ts",
        "packages/core/src/domain/chat/index.ts",
        "packages/core/src/domain/chat/queue-projection.ts",
        "packages/core/src/domain/composer/queue-edit-anchor.ts",
        "packages/core/src/transport/api/domains/chat.ts",
        "packages/core/src/transport/api/domains/session.ts",
        "packages/core/src/transport/mock/index.ts",
        "packages/core/src/transport/mock/run-send-stream.ts",
      ],
      sourceRefs: ["intent-07", "intent-09", "intent-20"],
    },
    {
      id: "l4-core-fold",
      goal: "承接 l3-registry-rewrite 与 l3-startup-wiring：core store/effects 对账收敛（user-delivery 收缩、删 morph/foreign/inflight、filelog key=messageId、apply-entry 剥离统一）与 segments sidecar 主键 messageId（runtime 受理直写、attachment-store 旧键只读兼容）",
      writes: [
        "packages/core/src/domain/chat/effects/user-delivery.ts",
        "packages/core/src/domain/chat/effects/registry.ts",
        "packages/core/src/domain/chat/effects/notice-record.ts",
        "packages/core/src/domain/chat/store.ts",
        "packages/core/src/domain/chat/store-types.ts",
        "packages/core/src/domain/chat/apply-entry-convert.ts",
        "packages/core/src/domain/chat/apply-entry.ts",
        "packages/runtime/src/services/session/attachment-store.ts",
        "packages/runtime/src/services/session/history-reader.ts",
        "packages/runtime/src/services/session-history.ts",
      ],
      sourceRefs: ["intent-07", "intent-17", "intent-20"],
    },
    {
      id: "l4-renderer-mobile-ui",
      goal: "承接 l3-dispatcher-transport 与 l3-edit-revoke-simplify：renderer 队列/技能提示/侧栏 + 移动壳 + ui/i18n 同步（字段 messageId、删 writeSegments 注入与旧状态词表残留）",
      writes: [
        "packages/renderer/src/**",
        "packages/mobile-renderer/src/**",
        "packages/ui/src/**",
      ],
      sourceRefs: ["intent-07", "intent-09", "intent-20"],
    },
  ],
  // ── L5 通知域 ───────────────────────────────────────────────────────
  [
    {
      id: "l5-delivery-port",
      goal: "承接 l4-protocol-transport 与 l4-core-fold：delivery-port 日志单状态机（通知域去通用内核适配、删 no-op store 与平行索引、bind 幂等复用 + 稳定代理句柄、删交接/单次重提）",
      writes: [
        "extensions/shared/delivery-port/**",
        "extensions/universal/session-manager/src/notify-delivery.ts",
      ],
      sourceRefs: ["intent-19", "intent-20"],
    },
    {
      id: "l5-notify-reconcile-claims",
      goal: "承接 l4-core-fold 与 l4-renderer-mobile-ui：notify-reconcile 重写（删三重判据/死亡对/5 遍扫描、意图先落盘）、ClaimLedger 缩为传输映射、deathSlots 持久键（pending:register 扩 deathSeq）与 session-manager 接线",
      writes: [
        "extensions/universal/session-manager/**",
        "extensions/universal/pending-notifications/**",
        "packages/runtime/src/services/session/notify-claims.ts",
        "packages/runtime/src/transport/session-manager-notify-bridge.ts",
        "packages/runtime/src/transport/session-manager-handler.ts",
        "packages/runtime/src/transport/server.ts",
        "packages/extension-protocol/src/contracts/pending__register.ts",
      ],
      sourceRefs: ["intent-19", "intent-20"],
    },
  ],
  // ── L6 周边与收尾 ───────────────────────────────────────────────────
  [
    {
      id: "l6-replicated-state",
      goal: "承接 l5-delivery-port：replicated-state 合并 modelId+thinkingLevel 单快照 + onApplied 同步发布（删 300ms 防抖与 setTimeout(0)）",
      writes: [
        "packages/runtime/src/services/session/replicated-state.ts",
        "packages/runtime/src/services/session/replicated-states.config.ts",
        "packages/runtime/src/services/session/session-state-projection.ts",
        "packages/runtime/src/services/session/session-state-query.ts",
        "packages/runtime/src/services/session/session-model-control.ts",
      ],
      sourceRefs: ["intent-19"],
    },
    {
      id: "l6-tail-reader-primitives",
      goal: "承接 l5-notify-reconcile-claims：tail-reader 坏行两拍跳过删除 + 共享 JSONL 尾读原语收敛（notify-bridge / edit-resend 两处尾读）",
      writes: [
        "packages/runtime/src/services/session/tail-reader.ts",
        "packages/runtime/src/services/session/tail-reader-frame.ts",
        "packages/runtime/src/infra/pi/jsonl-tail-read.ts",
        "packages/runtime/src/transport/session-manager-notify-bridge.ts",
      ],
      sourceRefs: ["intent-19"],
    },
    {
      id: "l6-docs-registry-sync",
      goal: "承接 l5-delivery-port 与 l5-notify-reconcile-claims：docs/constraints/data-source-registry/pi-semantics/e2e-map/test-guard/scripts 与扩展打包登记同步",
      writes: [
        "docs/**",
        "scripts/**",
        ".githooks/**",
        "extension-dependencies.json",
        "packages/shared/src/mandatory-extensions.json",
        "test-guard/**",
        "AGENTS.md",
      ],
      sourceRefs: ["intent-20"],
    },
  ],
  // ── L7 集成收尾 ─────────────────────────────────────────────────────
  [
    {
      id: "l7-tests-and-probes",
      goal: "承接 l6-replicated-state 与 l6-tail-reader-primitives 与 l6-docs-registry-sync：测试/探针/e2e 资产更新（删旧机制测试、补新契约单测、探针与 e2e-map 同步）",
      writes: [
        "packages/runtime/src/__tests__/**",
        "packages/runtime/src/services/session/__tests__/**",
        "packages/runtime/src/transport/__tests__/**",
        "packages/runtime/src/infra/pi/__tests__/**",
        "packages/runtime/test/**",
        "packages/runtime/probes/**",
        "packages/shared/src/__tests__/**",
        "packages/session-delivery/tests/**",
        "packages/core/src/domain/chat/__tests__/**",
        "packages/core/src/transport/mock/__tests__/**",
        "packages/core/probes/**",
        "extensions/**/__tests__/**",
        "e2e/**",
        "scripts/probes/**",
      ],
      sourceRefs: ["intent-19", "intent-20"],
    },
    {
      id: "l7-integration-closeout",
      goal: "承接 l7-tests-and-probes 与 l6-docs-registry-sync：全量单测/类型检查/验证脚本收口与层末真实集成（validate-runtime-bundle、bundle-extensions、跨进程字面量、doc-symbol-drift）",
      sourceRefs: ["intent-20"],
    },
  ],
];

// 改动范围白名单（路径段级；规格目录自动计入，此处显式列出便于范围呈报）
// 为什么不是整个 packages/ 与 scripts/：tree-plant 注释基线扫描器不解析正则字面量，仓库既有若干
// 含引号正则的文件（services/scanners/skill-scanner.ts、pi-store-bundle.test.ts、scripts/check-*.mjs
// 等）会被误报「字符串字面量未终止」使 root 红；任务根收窄到本次真实改动面，排除这些无关文件。
// 规格目录 spec 由门禁自动计入，不在此重复声明（声明了会被要求节点 writes 认领）。
export const taskRoots = [ // oe-exempt:20261220:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  "packages/shared/",
  "packages/session-delivery/",
  "packages/runtime/src/services/session/",
  "packages/runtime/src/services/ports/",
  "packages/runtime/src/services/session-history.ts",
  "packages/runtime/src/transport/",
  "packages/runtime/src/__tests__/",
  "packages/runtime/src/infra/pi/entry-tree-builder.ts",
  "packages/runtime/src/infra/pi/session-store.ts",
  "packages/runtime/src/infra/pi/session-model-tail-read.ts",
  "packages/runtime/src/infra/pi/jsonl-tail-read.ts",
  "packages/runtime/src/infra/pi/pi-rejection.ts",
  "packages/runtime/src/infra/pi/__tests__/pi-semantics-bundle-1.test.ts",
  "packages/runtime/src/infra/pi/__tests__/pi-semantics-skill-expansion-golden.test.ts",
  "packages/runtime/src/index.ts",
  "packages/runtime/src/interfaces.ts",
  "packages/runtime/test/",
  "packages/runtime/probes/",
  "packages/core/src/domain/chat/",
  "packages/core/src/domain/composer/",
  "packages/core/src/extension-host/container-navigation.ts",
  "packages/core/src/transport/",
  "packages/core/probes/",
  "packages/renderer/src/",
  "packages/mobile-renderer/src/",
  "packages/ui/src/",
  "packages/extension-protocol/src/",
  "packages/subagent-core/src/execution/service/",
  "packages/subagent-core/src/core/",
  "extensions/",
  "docs/",
  "e2e/",
  "test-guard/",
  ".githooks/",
  "scripts/shared-module-registry.json",
  "scripts/check-cross-process-literals.mjs",
  "scripts/check-chat-log-completeness.mjs",
  "scripts/check-pi-semantics.mjs",
  "scripts/check-domain-slices.mjs",
  "scripts/check-system-notice-contract.mjs",
  "scripts/check-record-write-surface.mjs",
  "scripts/check-extension-dependencies.mjs",
  "scripts/check-extension-files.mjs",
  "scripts/check-doc-symbol-drift.mjs",
  "scripts/validate-constraints.mjs",
  "scripts/validate-e2e-map.mjs",
  "scripts/gen-integration-fs-pool.mjs",
  "scripts/check-integration-fs-pool.mjs",
  "scripts/__tests__/",
  "scripts/probes/edit-resend/",
  "scripts/perf-probes/",
  "scripts/perf/",
  "extension-dependencies.json",
  ".changeset/",
  "packages/runtime/src/infra/pi/pi-protocol.ts",
  "packages/subagent-core/src/execution/persistence/",
  "AGENTS.md",
];

// 禁改路径：staged 打包产物 / 依赖树 / bare 仓
export const forbiddenPaths = [ // oe-exempt:20261220:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  "apps/electron/resources/",
  "node_modules/",
  "dist/",
  ".bare/",
];

// 设计锁定文件：契约骨架与测试探针壳，实现期不改（root 逐文件哈希冻结）
export const lockedGlobs = [ // oe-exempt:20261220:framework:tree-plant 规格导出由外部 gate.mjs 动态加载
  "packages/shared/src/message-identity.ts",
  "packages/session-delivery/src/outbox.ts",
  "spec/probes/*.mjs",
];

// 整份规格对应的 intent 消息标识（run/intent.json 全集）
export const sourceRefs = [
  "intent-01",
  "intent-02",
  "intent-03",
  "intent-04",
  "intent-05",
  "intent-06",
  "intent-07",
  "intent-08",
  "intent-09",
  "intent-11",
  "intent-12",
  "intent-13",
  "intent-14",
  "intent-15",
  "intent-16",
  "intent-17",
  "intent-19",
  "intent-20",
];

export const goals = [
  "消息身份由 runtime 生成、单形态 messageId，renderer 不生成领域 id（intent-07）",
  "最小原型 + 唯一权威源：未送达存 outbox、已送达归 pi sessionFile，已送达不留副本（intent-07/08/17）",
  "message_end(user) 即 delivered，不做每条消息查持久化层；残余不一致靠启动单槽校验（intent-17/20）",
  "采纳审计全部简化项：删旧补偿层（合批/五态/对账器/重放/msg-id-mapper/user-key-registry 等）（intent-19/20）",
  "按副作用报告联动全链同批同步：协议/核心/渲染/移动/通知/周边与文档门禁（intent-20）",
];

export const exclusions = [
  "events-projection 双源删源与水位合层不做（本期只收敛补读入口，单源化另立设计包）；代价：双源与三水位并存期继续存在，投影维护成本未降。",
  "tail-reader assistant/toolResult/custom 摘要配对全量删除不做（本期只删坏行两拍跳过并清理 deferId/clientUuid 索引）；代价：非 user 消息的摘要配对逻辑保留。",
  "session-journal-read 并入 runtime 共享读原语不做（跨包红线，保持两份登记实现）；代价：两处 JSONL 读实现并存需同步维护。",
  "SCALAR_STATE_DEBOUNCE_MS 的 record-entry 失效防抖退役不做（独立机制，不随本次删）；代价：该防抖与标量快照改造并存。",
  "命令在对话流持久可见（taiji.command custom entry）不做（新产品需求，非投递正确性）；代价：命令执行结果仍不持久展示。",
  "旧 delivery-records/*.jsonl 启动一次性迁移不做（旧在途忽略 + warn，旧会话只读兼容）；代价：升级瞬间未落盘的旧在途消息丢失需用户重发。",
  "移动端传输层 requestKey 不做（runtime 生成 messageId 且 runtime 恢复路径按 messageId 幂等；仅 renderer 回执丢失后人为重发按新消息处理）；代价：极少数回执丢失场景下用户手动重发会产生一条重复消息。",
  "单槽只护最后一条：接受写盘失败 + 继续发新消息双重故障下前一条丢失（用户裁决）；代价：极端双重故障下前一条消息不可恢复。",
];
