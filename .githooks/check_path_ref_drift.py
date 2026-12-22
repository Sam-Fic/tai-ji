#!/usr/bin/env python3
# 路径引用漂移检查：staged 变更删除/移动了文件时，全仓代码与脚本范围 grep 旧路径的
# 字符串残留引用——检查触发正则 / 测试 fixture / 构建与钩子脚本里内嵌的路径不随迁移
# 更新 = 防线静默失效（钩子不触发、测试 ENOENT，要到 CI 或构建才暴露；v0.10.14 轮
# 实例：markdown-sanitize.ts 迁 renderer→ui 后 install-hooks.sh 触发正则与检查测试
# fixture 仍指老路径）。
#
# 匹配口径：旧路径去扩展名的完整相对串；正则转义形态（`foo\.ts`）与普通形态同判
# （模式中 `.` 匹配字面 `.` 或 `\.`）。只查 tracked 文本文件，docs/ 排除（历史叙述
# 引用旧位置合法，其映射面由 check-doc-symbol-drift.mjs 管辖）。
#
# 豁免：PATH_REF_EXEMPT（下方登记表，唯一登记处，逐条附理由）——仅限两类：①残留
# 引用合理保留（该引用不随迁移更新是有意为之）；②匹配口径副作用误伤（命中行实际
# 不引用旧路径，如去扩展名 stem 前缀碰撞到仍存在的同前缀文件）；新豁免须先在此登
# 记再加白，禁止改检查逻辑绕过。
#
# 用法：node/pre-commit 直跑 `python3 .githooks/check_path_ref_drift.py`；staged 无
# 删除/移动时零成本放行。

from __future__ import annotations
import re
import subprocess
import sys

# (旧路径, 引用文件完整相对路径) → 理由。按完整路径精确匹配。空表为常态；登记即声明该条目属文件头两类豁免之一：残留引用类 =「不随迁移更新是有意为之」，误伤类 =「命中行不引用旧路径、属匹配口径副作用」。
PATH_REF_EXEMPT = {
    # workflow 域重做（B6）同前缀误伤：去扩展名 stem 为仍存在的 workflow-next.ts 的前缀。
    ("packages/renderer/src/stores/workflow.ts",
     "scripts/check-session-scoped-state-census.mjs"): "prefix-collision-workflow-next",
    ("packages/renderer/src/stores/workflow.ts",
     "scripts/overlay-refactor/check-test-anchors.mjs"): "prefix-collision-workflow-next",
    # 退役守卫阴性断言：明确断言旧 store 已删除（!existsSync），防复活。
    ("packages/renderer/src/stores/workflow.ts",
     "scripts/overlay-refactor/check-run-detail-static.mjs"): "retirement-guard",
    # workflow-redesign 旧域探针：引用的模块已随 B6 删除，探针不再执行（e2e-map 标 [历史/B7]），
    # 由 B7 统一退役清理。
    ("extensions/universal/subagent-workflow/src/workflow2/tools.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "legacy-probe-retire-in-B7",
    ("packages/subagent-core/src/workflow2/engine/engine.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "legacy-probe-retire-in-B7",
    ("packages/subagent-core/src/workflow2/engine/engine.ts",
     "scripts/probes/workflow-redesign/b37-lib.mjs"): "legacy-probe-retire-in-B7",
    ("packages/subagent-core/src/workflow2/storage/run-log-store.ts",
     "scripts/probes/workflow-redesign/b37-lib.mjs"): "legacy-probe-retire-in-B7",
    ("packages/shared/src/workflow.ts",
     "scripts/probes/workflow-redesign/b14-static-scan-architecture.mjs"): "legacy-probe-retire-in-B7",
    # 消息域重构 l4-protocol-transport 退役面：message-client-uuid.ts（u- 发号器）已删，
    # spec 三处引用皆阴性语义——layers.mjs writes 表登记删除责任、integration-legacy-deletion
    # 删除清单、renderer-protocol-messageid 探针断言不存在（防复活），同 corrupt-quarantine 先例。
    ("packages/core/src/domain/chat/message-client-uuid.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/core/src/domain/chat/message-client-uuid.ts",
     "spec/probes/integration-legacy-deletion.mjs"): "retirement-guard",
    ("packages/core/src/domain/chat/message-client-uuid.ts",
     "spec/probes/renderer-protocol-messageid.mjs"): "retirement-guard",
    # 消息域重构退役面阴性探针（spec 冻结资产，引用即检查语义——retirement-guard
    # 同族）：storage-outbox-shape 断言 corrupt-quarantine 保持已删（防复活），
    # integration-legacy-deletion 的删除清单登记同语义。
    ("packages/session-delivery/src/corrupt-quarantine.ts",
     "spec/probes/storage-outbox-shape.mjs"): "retirement-guard",
    ("packages/session-delivery/src/corrupt-quarantine.ts",
     "spec/probes/integration-legacy-deletion.mjs"): "retirement-guard",
    # usage 统计页重构退役面阴性扫描探针（static-cleanup.mjs）：断言旧扫描链/旧组件
    # 保持不存在（防复活）——引用即检查语义本身，同 workflow-redesign retirement-guard 先例。
    ("packages/core/src/domain/usage/usage-aggregate.ts",
     "scripts/probes/statistic-page/static-cleanup.mjs"): "retirement-guard",
    ("packages/core/src/domain/usage/__tests__/usage.test.ts",
     "scripts/probes/statistic-page/static-cleanup.mjs"): "retirement-guard",
    ("packages/runtime/src/services/usage/usage-stats-service.ts",
     "scripts/probes/statistic-page/static-cleanup.mjs"): "retirement-guard",
    ("packages/runtime/src/services/usage/usage-stats-service.test.ts",
     "scripts/probes/statistic-page/static-cleanup.mjs"): "retirement-guard",
    ("packages/runtime/src/__tests__/services/usage/usage-stats-fault-tolerance.test.ts",
     "scripts/probes/statistic-page/static-cleanup.mjs"): "retirement-guard",
    # workflow-redesign B13/B14 阴性扫描探针：断言退役面保持不存在（防复活），
    # 引用即检查语义本身；b7-probe-ext 为 stem 前缀碰撞误伤（workflow-notify-reconcile.ts
    # 仍存在，旧 workflow-notify.ts 的去扩展名 stem 是其前缀）。
    # [M3] batch.js 阴性断言同族（subagent_batch 工具与执行体已退役，防复活）。
    ("packages/subagent-core/workflows/batch.js",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("extensions/universal/subagent-workflow/src/interface/tool/tool-workflow-script.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("extensions/universal/subagent-workflow/src/interface/tool/tool-workflow.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    # [E28 收口] 方言解析器文件族 + workflow-record-entry 读侧分类族 assertNoFile
    # 退役守卫（防复活——引用即检查语义本身，同上 retirement-guard 先例）
    ("packages/subagent-core/src/shared/workflow-dag-parser.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/shared/workflow-dag-parser-scope.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/shared/script-analysis.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/shared/script-analysis-ast.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/shared/script-analysis-rule-checks.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/workflow-record-entry.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/workflow-record-entry.ts",
     "scripts/probes/workflow-redesign/b14-static-scan-architecture.mjs"): "retirement-guard",
    ("extensions/universal/subagent-workflow/src/workflow-notify.ts",
     "scripts/probes/workflow-redesign/b7-probe-ext.ts"): "new-path-substring-fp",
    # workflow-redesign 原生切轨（E11）：legacy-script-bridge 已删，B13/B15 阴性断言
    # 引用旧路径 = 防复活检查语义本体（retirement-guard 同族）。
    ("extensions/universal/subagent-workflow/src/workflow2/legacy-script-bridge.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("extensions/universal/subagent-workflow/src/workflow2/legacy-script-bridge.ts",
     "scripts/probes/workflow-redesign/b15-native-artifacts.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/blueprint-attribution.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/blueprint-match.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/dag/layout-edges.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/dag/layout.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/overlay/WorkflowVizUnsupported.vue",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/renderer/src/components/panel/workflow-viz/overlay/overlay-fallback-groups.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/skill-discovery.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/worker-host.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/worker-message-pump.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("packages/subagent-core/src/orchestration/worker-script-builder.ts",
     "scripts/probes/workflow-redesign/b13-static-scan-features.mjs"): "retirement-guard",
    ("scripts/s2-session-entry-diff.mjs",
     "scripts/probes/workflow-redesign/b14-static-scan-architecture.mjs"): "retirement-guard",
    # 退役守卫检查（scripts/check-wool-retirement.mjs）：断言已删除的羊毛界面/类型文件保持
    # 不存在（防复活），引用即检查语义本身
    ("packages/renderer/src/components/settings/provider/WoolWizard/WoolWizard.vue",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/components/settings/provider/WoolWizard/WoolEntryCard.vue",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/components/settings/provider/__tests__/WoolWizard.test.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/composables/features/settings/useWool.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/composables/features/settings/useWoolEntries.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/composables/features/settings/useWoolWizard.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/composables/features/settings/__tests__/useWool.test.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/i18n/locales/zh-CN/wool.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/renderer/src/i18n/locales/en-US/wool.ts",
     "scripts/check-wool-retirement.mjs"): "retirement-guard",
    ("packages/shared/src/wool.ts",
     "packages/shared/src/__tests__/wool.test.ts"): "retirement-guard",
    # mock→真实进程层迁移史叙述（e2e/tray-entry-real.spec.ts 头注）：tray-panel-interact
    # 设计 §3.4 M2 原文把入口链断言落点写在两个 mock spec，动笔前核实发现该链路在 mock 层
    # 结构性不可达，断言整体迁到真实进程层 spec；两个旧 spec 收窄后零可跑用例、随迁移删除
    # （对账登记 = docs/testing/e2e-map.json E2E-MOCK-01 / E2E-REAL-01），无新路径可指，
    # 头注引用属历史叙述非功能性引用
    ("e2e/workflow-viz-overlay.spec.ts",
     "e2e/tray-entry-real.spec.ts"): "migration-narrative：tray-entry-real.spec.ts 头注记载设计 §3.4 M2 原文落点与 mock→真实进程层迁移史，两个旧 spec 已随迁移删除、无新路径可指，属历史叙述引用非功能性引用",
    ("e2e/workflow-sidebar-sync.spec.ts",
     "e2e/tray-entry-real.spec.ts"): "migration-narrative：tray-entry-real.spec.ts 头注记载设计 §3.4 M2 原文落点与 mock→真实进程层迁移史，两个旧 spec 已随迁移删除、无新路径可指，属历史叙述引用非功能性引用",
    # 旧链回流守卫（scripts/check-history-read-model.mjs 组2）：断言已退役的
    # history-rebuild-cache.ts 保持不存在（防回流），引用即检查语义本身
    ("packages/runtime/src/services/session/history-rebuild-cache.ts",
     "scripts/check-history-read-model.mjs"): "retirement-guard",
    # Block.vue 已随聚合块改造退役（chat-flow-process-aggregate u-wiring）；命中行
    # check-session-hidden-surface.mjs 引用的是仍存在的 BlockScrollBox.vue——去扩展名
    # stem（…/chat/Block）是它文件名的前缀，属匹配口径副作用误伤，非旧路径残留引用
    ("packages/ui/src/features/chat/Block.vue",
     "scripts/check-session-hidden-surface.mjs"): "stem-prefix-collision：引用对象是仍存在的 BlockScrollBox.vue（hidden-surface 豁免清单条目），非已删除的 Block.vue",
    # probes/ → scripts/perf-probes/ 整体迁移：66 条命中逐一核验，命中行引用的全是迁移后
    # 新路径 scripts/perf-probes/<name>（剥掉 scripts/perf-probes/ 前缀后零命中，全仓无
    # 真实旧路径引用），被误判只因匹配口径是无边界 stem 子串——新路径串内含旧路径
    # 子串 probes/<name>（scripts/perf- 之后即 probes/…），属文件头类别②匹配口径副作用误伤
    ("probes/analyze-clean-cpu.mjs",
     "scripts/perf-probes/analyze-clean-cpu.mjs"): "new-path-substring-fp",
    ("probes/analyze-component-attribution.mjs",
     "scripts/perf-probes/analyze-component-attribution.mjs"): "new-path-substring-fp",
    ("probes/analyze-gpu-arms.mjs",
     "scripts/perf-probes/analyze-gpu-arms.mjs"): "new-path-substring-fp",
    ("probes/analyze-original-baseline.mjs",
     "scripts/perf-probes/analyze-original-baseline.mjs"): "new-path-substring-fp",
    ("probes/analyze-renderer-native.mjs",
     "scripts/perf-probes/analyze-renderer-native.mjs"): "new-path-substring-fp",
    ("probes/b5-start-instance.sh",
     "scripts/perf-probes/b5-start-instance.sh"): "new-path-substring-fp",
    ("probes/b5-start-instance.sh",
     "scripts/perf-probes/gpu-trace.mjs"): "new-path-substring-fp",
    ("probes/b5-start-instance.sh",
     "scripts/perf-probes/lib/harness.mjs"): "new-path-substring-fp",
    ("probes/check-clean-artifacts.mjs",
     "scripts/perf-probes/check-clean-artifacts.mjs"): "new-path-substring-fp",
    ("probes/check-final-reports.mjs",
     "scripts/perf-probes/check-final-reports.mjs"): "new-path-substring-fp",
    ("probes/cpuprofile-to-folded.mjs",
     "scripts/perf-probes/cpuprofile-to-folded.mjs"): "new-path-substring-fp",
    ("probes/csp-worker-probe.cjs",
     "packages/renderer/index.html"): "new-path-substring-fp",
    ("probes/csp-worker-probe.cjs",
     "scripts/perf-probes/csp-worker-probe.cjs"): "new-path-substring-fp",
    ("probes/deriv-family.mjs",
     "scripts/perf-probes/deriv-family.mjs"): "new-path-substring-fp",
    ("probes/edge-fade-mask.mjs",
     "scripts/perf-probes/edge-fade-mask.mjs"): "new-path-substring-fp",
    ("probes/fixtures/gen-fixtures.mjs",
     "scripts/perf-probes/fixtures/gen-fixtures.mjs"): "new-path-substring-fp",
    ("probes/fixtures/original-45k.json",
     "scripts/perf-probes/b5-start-instance.sh"): "new-path-substring-fp",
    ("probes/follow-health.mjs",
     "scripts/perf-probes/follow-health.mjs"): "new-path-substring-fp",
    ("probes/golden/rail-texts.json",
     "scripts/perf-probes/rail-visual-diff.mjs"): "new-path-substring-fp",
    ("probes/gpu-compare.mjs",
     "scripts/perf-probes/gpu-compare.mjs"): "new-path-substring-fp",
    ("probes/gpu-trace.mjs",
     "scripts/perf-probes/gpu-trace.mjs"): "new-path-substring-fp",
    ("probes/ignore-match-fuzz.mjs",
     "scripts/perf-probes/ignore-match-fuzz.mjs"): "new-path-substring-fp",
    ("probes/lib/harness.mjs",
     "scripts/perf-probes/analyze-clean-cpu.mjs"): "new-path-substring-fp",
    ("probes/lib/harness.mjs",
     "scripts/perf-probes/cpuprofile-to-folded.mjs"): "new-path-substring-fp",
    ("probes/perf-clean-cpu.mjs",
     "scripts/perf-probes/perf-clean-cpu.mjs"): "new-path-substring-fp",
    ("probes/perf-component-render.mjs",
     "scripts/perf-probes/perf-component-render.mjs"): "new-path-substring-fp",
    ("probes/perf-derivatives.mjs",
     "scripts/perf-probes/deriv-family.mjs"): "new-path-substring-fp",
    ("probes/perf-derivatives.mjs",
     "scripts/perf-probes/perf-derivatives.mjs"): "new-path-substring-fp",
    ("probes/perf-forced-layout.mjs",
     "scripts/perf-probes/perf-forced-layout.mjs"): "new-path-substring-fp",
    ("probes/perf-ignore-match.mjs",
     "scripts/perf-probes/perf-ignore-match.mjs"): "new-path-substring-fp",
    ("probes/perf-pi-coldstart.mjs",
     "scripts/perf-probes/perf-pi-coldstart.mjs"): "new-path-substring-fp",
    ("probes/perf-shiki-worker.mjs",
     "scripts/perf-probes/perf-shiki-worker.mjs"): "new-path-substring-fp",
    ("probes/perf-shiki-worker.mjs",
     "scripts/perf-probes/shiki-family.mjs"): "new-path-substring-fp",
    ("probes/perf-ttft.mjs",
     "packages/runtime/src/services/file-service.ts"): "new-path-substring-fp",
    ("probes/perf-ttft.mjs",
     "scripts/perf-probes/perf-ttft.mjs"): "new-path-substring-fp",
    ("probes/rail-visual-diff.mjs",
     "scripts/perf-probes/rail-visual-diff.mjs"): "new-path-substring-fp",
    ("probes/scroll-churn.mjs",
     "scripts/perf-probes/scroll-churn.mjs"): "new-path-substring-fp",
    ("probes/scroll-count.mjs",
     "scripts/perf-probes/scroll-count.mjs"): "new-path-substring-fp",
    ("probes/shiki-fallback-probe.mjs",
     "scripts/perf-probes/shiki-fallback-probe.mjs"): "new-path-substring-fp",
    ("probes/shiki-family.mjs",
     "scripts/perf-probes/shiki-family.mjs"): "new-path-substring-fp",
    ("probes/shiki-html-diff.mjs",
     "scripts/perf-probes/shiki-html-diff.mjs"): "new-path-substring-fp",
    ("probes/streaming-placeholder.mjs",
     "scripts/perf-probes/streaming-placeholder.mjs"): "new-path-substring-fp",
    ("probes/tree-flags-probe.mjs",
     "scripts/perf-probes/tree-flags-probe.mjs"): "new-path-substring-fp",
    ("probes/vp/vp.mjs",
     "scripts/perf-probes/vp/vp.mjs"): "new-path-substring-fp",
    # message-domain L1 身份读取链（l1-runtime-identity-readchain）：user-key-registry /
    # reattach-delivery-trigger 整文件删除。spec/probes 三探针为 !exists 防复活断言（引用
    # 即检查语义本身，retirement-guard 先例）；spec/layers.mjs 为 tree-plant root 冻结基线
    # （writes 授权清单登记，节点执行删除后登记保留原样属预期，禁改冻结文件）。
    ("packages/runtime/src/services/session/user-key-registry.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/user-key-registry.ts",
     "spec/probes/integration-legacy-deletion.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/user-key-registry.ts",
     "spec/probes/runtime-command-short-circuit.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/reattach-delivery-trigger.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/reattach-delivery-trigger.ts",
     "spec/probes/integration-legacy-deletion.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/reattach-delivery-trigger.ts",
     "spec/probes/runtime-edit-revoke-simplify.mjs"): "retirement-guard",
    ("packages/runtime/src/services/session/reattach-delivery-trigger.ts",
     "spec/probes/trunk-startup-slot-verify.mjs"): "retirement-guard",
    # 消息域重构 session-delivery 内核收敛步的自删写面（corrupt-quarantine/lru/旧
    # delivery 测试族）：spec/layers.mjs writes 表按任务期实写登记（tree-plant root
    # 冻结基线，禁改），节点执行删除后登记保留原样属预期，retirement-guard 同族先例。
    ("packages/session-delivery/src/corrupt-quarantine.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/src/lru.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-command-lane.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-dedup-v3.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-dispatch.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-edit.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-envelope-meta.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-inflight.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-intent.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-migration.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-on-failure.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-ownership-adopt.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-ownership-api.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-ownership-state.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-ownership-view.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-payload.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-proof-details-id.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-receipt-anchor.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-receipt.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-settled-per-message.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-settled.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-store.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/delivery-warn.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/lru.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/session-delivery/tests/s5-kernel-anchor.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    # core message-client-uuid l7 测试写面（u- 发号器族随消息身份单形态收敛自删）：
    # spec/layers.mjs writes 表登记删除责任，同上 retirement-guard。
    ("packages/core/src/domain/chat/__tests__/message-client-uuid.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    ("packages/core/src/domain/chat/__tests__/use-chat-sidecar-eviction.test.ts",
     "spec/layers.mjs"): "retirement-guard",
    # host-internals msg-id-mapper 退役面（marker-context-filter 取代）：spec 阴性探针
    # !exists 防复活断言（引用即检查语义本身）+ taiji.client-msg-id 契约删除断言，
    # retirement-guard 同族。
    ("extensions/taiji/host-internals/src/msg-id-mapper.ts",
     "spec/probes/identity-context-filter.mjs"): "retirement-guard",
    ("extensions/taiji/host-internals/src/msg-id-mapper.ts",
     "spec/probes/identity-marker-single-form.mjs"): "retirement-guard",
    ("extensions/taiji/host-internals/src/msg-id-mapper.ts",
     "spec/probes/integration-legacy-deletion.mjs"): "retirement-guard",
    ("packages/extension-protocol/src/contracts/taiji.client-msg-id.ts",
     "spec/probes/identity-context-filter.mjs"): "retirement-guard",
    # runtime prune 锁定注释指向的 msg-id-mapper.test.ts 随 mapper 退役：RV2-3/RV2-4
    # （顺序捕获/惰性跳头/队列上限）与 RV-3（摘要捕获/幽灵清除）锁定语义无后继文件，
    # 注释保留为历史锁记（残留引用合理保留）。
    ("extensions/taiji/host-internals/src/__tests__/msg-id-mapper.test.ts",
     "packages/runtime/src/services/session/__tests__/tail-reader-prune-final.test.ts"): "retirement-guard",
    ("extensions/taiji/host-internals/src/__tests__/msg-id-mapper.test.ts",
     "packages/runtime/src/services/session/__tests__/tail-reader-prune-round2.test.ts"): "retirement-guard",
}

SCAN_PATHSPEC = [
    ".",
    ":(exclude)docs",
    ":(exclude)pnpm-lock.yaml",
    # 自排除：PATH_REF_EXEMPT 登记行含已删路径字面量，属登记数据非残留引用
    ":(exclude).githooks/check_path_ref_drift.py",
]


def staged_removed_paths():
    """staged 删除(D)/重命名(R*)的旧路径清单。"""
    out = subprocess.run(
        ["git", "diff", "--cached", "--name-status", "--diff-filter=RD"],
        capture_output=True, text=True,
    )
    if out.returncode != 0:
        print(f"[path-ref-drift] git diff 失败：{out.stderr.strip()}")
        sys.exit(2)
    paths = []
    for line in out.stdout.splitlines():
        parts = line.split("\t")
        if parts[0].startswith("R") and len(parts) >= 3:
            paths.append(parts[1])  # rename：旧路径在第 2 列
        elif parts[0] == "D" and len(parts) >= 2:
            paths.append(parts[1])
    return paths


def path_to_pattern(rel_path):
    """旧路径 → 残留引用正则：去扩展名字面串，`.` 匹配 `.` 或 `\\.`（正则转义形态同判）。"""
    stem = re.sub(r"\.[^./]+$", "", rel_path)
    # 替换产物 `\\?\\.`（ERE）= 可选前置反斜杠 + 字面点，普通 `foo.ts` 与源码正则
    # 转义 `foo\\.ts` 同判；写成 `\\\\.`（字面反斜杠 + 任意字符）会让含点 stem
    # （如 X.test.ts 去扩展名后的 X.test）的普通形态永不命中。
    return re.escape(stem).replace("\\.", "\\\\?\\.")


def self_check_pattern():
    """匹配口径探针（纯内存，毫秒级）：stem 含点的路径（如 X.test.ts）构造出的
    pattern 必须普通形态与正则转义形态同判（文件头「匹配口径」的机器化）。检查器
    自身口径破损 = 防线静默失效，与被检查对象同类故障，须 fail-fast。"""
    pattern = path_to_pattern("pkg/dir/Example.test.ts")
    for label, sample in [
        ("普通形态", 'ref "pkg/dir/Example.test.ts"'),
        ("正则转义形态", 'ref "pkg/dir/Example\\.test.ts"'),
    ]:
        if not re.search(pattern, sample):
            print(f"[path-ref-drift] 匹配口径自检失败：{label}样例 {sample!r} 未被 "
                  f"pattern {pattern!r} 命中；禁止改 path_to_pattern 的同判口径绕过，"
                  "确需调整先同步文件头「匹配口径」声明与本探针")
            sys.exit(2)


def points_at_sibling_only(line, old):
    """命中行是否只指向同 stem 不同扩展名的兄弟文件（如旧 preload.js 删除后行内引用
    全部是 preload.ts）——去扩展名匹配的副作用误伤，非残留，豁免。行内含任一旧扩展名
    具体引用、或只有裸 stem 引用（指向不明，旧文件删除后失效）时按残留处理。"""
    stem = re.sub(r"\.[^./]+$", "", old)
    old_ext = old[len(stem):]
    exts = re.findall(re.escape(stem) + r"\.([A-Za-z0-9]+)", line)
    return bool(exts) and all("." + e != old_ext for e in exts)


def grep_pattern(pattern):
    out = subprocess.run(
        ["git", "grep", "-E", "-I", "-n", "-e", pattern, "--", *SCAN_PATHSPEC],
        capture_output=True, text=True,
    )
    if out.returncode not in (0, 1):
        print(f"[path-ref-drift] git grep 失败：{out.stderr.strip()}")
        sys.exit(2)
    return [l for l in out.stdout.splitlines() if l.strip()]


def main():
    removed = staged_removed_paths()
    if not removed:
        print("[path-ref-drift] OK：staged 无删除/移动文件，跳过路径残留检查")
        return

    self_check_pattern()

    hits = []
    for old in removed:
        pattern = path_to_pattern(old)
        for line in grep_pattern(pattern):
            if points_at_sibling_only(line, old):
                continue
            ref_file = line.split(":", 1)[0]
            if (old, ref_file) in PATH_REF_EXEMPT:
                continue
            hits.append((old, line))

    if hits:
        print("[path-ref-drift] 失败：删除/移动的旧路径仍有残留引用（防线/配置静默失效风险）")
        for old, line in hits:
            print(f"  ✗ {line}")
            print(f"    （旧路径 {old}）")
        print("[FIX] 逐条把引用更新为迁移后的新路径；确属有意保留的引用，"
              "先在 .githooks/check_path_ref_drift.py 的 PATH_REF_EXEMPT 登记理由后重试。")
        sys.exit(1)
    print(f"[path-ref-drift] OK：{len(removed)} 个删除/移动路径无残留引用")


if __name__ == "__main__":
    main()
