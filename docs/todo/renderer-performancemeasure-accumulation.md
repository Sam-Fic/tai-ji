# renderer 多轮会话增删循环 PerformanceMeasure 无界累积（待取证）

状态：未修复，待取证——T19 真机探针（`scripts/perf-probes/heap-snapshot-diff-probe.mjs`）在 dev 实例上双拍堆快照实测：会话增删两循环后 `heapUsed` 78.2 → 101.4 → 116.5 MiB（|Δ|=38.3MiB，超出 8MiB 容差），支配聚类 top = **PerformanceMeasure +2.06MiB（2528 → 20057 实例，每循环 ~17.5k 条未释放）**。发现于 2026-12-13 frontend-incremental 真机验收（dev 实例 + faux 流式装配）。

## 已排除的归属

- 本次改动（frontend-incremental 两 wave，53d7bed41 + 01cd6ff67，100 文件）diff 中**零 `performance.mark` / `performance.measure` 新增**——创建者不在本次改动面。
- 全仓 `packages/renderer/src`、`packages/ui/src`、`packages/core/src` 生产代码（非测试）grep `performance.measure(` / `performance.mark(` **零命中**——创建者在依赖库内部（候选：Vue dev 追踪、vite dev client、Electron devtools 桥、其它 npm 依赖），非项目代码显式调用。
- dev-only 嫌疑高：dev 实例 = vite dev + Vue dev 特性全开；prod 构建剥 dev client 后该来源可能消失。**未在 prod 形态验证**（T19 只跑过 dev）。

## 下一步（取证步骤）

1. 重启 dev 实例，CDP `HeapProfiler.takeHeapSnapshot` 后按 `PerformanceMeasure` 节点的 `name` 字段聚合分布（快照里 name 可读）——确定是哪个库在打点（预期形态：`vue:*` / `vite:*` / `electron:*` 前缀）。
2. 若确认 dev-only 来源：T19 探针加支配链白名单（排除 dev 噪声聚类后判定 LEAK_BOUNDED），case 恢复可判；并在本文件登记来源与 prod 不受影响的证据。
3. 若 prod 形态同样出现（打包产物跑同探针仍无界增长）：升级为真实缺陷，定位创建者并修（measure 缓冲需 clearResourceTimings 或改计数器）。

## 关联

- 验收 case：frontend-incremental acceptance.md T19（裂缝③双拍 V8 Heap Snapshot，F12）。
- 探针本身已验证可用（快照采集、差值计算、支配链聚类输出均正常工作），仅终态判定被该来源支配。
