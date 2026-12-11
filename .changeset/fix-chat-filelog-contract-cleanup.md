---
'@zhushanwen/extension-protocol': minor
---

Remove the orphaned `taiji:model-select` contract registration.

**BREAKING（0.x 版本线按 pre-1.0 惯例以 minor 记录）**：`@zhushanwen/extension-protocol` 删除契约登记面 `contracts/taiji__model-select.ts`（`TaijiModelSelectContract` 及其 Producer/Schema 导出）与 contracts 索引条目 `taiji:model-select`。零生产者零消费者（源码侧 MODEL_SELECT_CUSTOM_TYPE 通道已随 063255ee2 前的 retirement changeset 退役）；孤儿登记的唯一残留消费面是 git 忽略的构建产物 chunk（干净检出 contracts-index-sync 门禁红）。迁移：模型切换语义由 pi 落盘 `model_change` entry 承载（pi-semantics PS-76/PS-111）。
