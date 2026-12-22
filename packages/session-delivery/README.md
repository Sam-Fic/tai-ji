# @zhushanwen/session-delivery

Session 消息投递内核：零 pi 依赖的策略层。受理即出站（一条目一次 send）、送达确认三锚、失败留队并上报；同时承载消息 outbox 契约（未送达消息的唯一持久形态与启动单槽校验纯函数）。

## 设计原则

- **零 pi 依赖**：内核不 import pi 包任何符号。steer/followUp/triggerTurn/streamingBehavior 等 pi 词汇封闭在两侧适配器内。
- **持久化两段**（唯一权威源，`outbox.ts` 契约）：未送达 = taiji 侧 outbox（每 session 一份 `outbox.json`，tmp+rename 原子写）；已送达 = pi 会话文件 user entry（文本尾 shared marker），taiji 不留副本。内核不写终局行、不建终局索引。
- **端口注入**：`DeliveryPort` 是内核与外部世界的唯一接口（supportedPayloads / isIdle / send / subscribeSettled）。busy 判定不经 port 询问：受理即出站，内核只防自身在途重入。
- **意图驱动**：调用方声明投递意图（`DeliveryIntent`），intent → pi 参数的翻译在适配器内。

## 出站模型

- **受理即出站**：send 受理后立即单条投递（一条目一次 `port.send`），无合批窗口、无忙闲门禁；合批形态如需要由 port 提交侧承载。
- **送达确认三锚**（提交方申报 `receiptAnchor`）：`'marker'`（用户文本，回执命中确认）/ `'acceptance'`（受理即终局）/ `'details-id'`（凭据检查函数 `proofCheck` 确认，调用点 `confirmDeliveredByProof`）。
- **失败留队并上报**（`DeliveryFailurePolicy` 单值 `'retain'`）：首败后条目保持 pending 留队（移队尾让位）+ `lastError` 记录 + 显式上报（`onSettled('rejected')` / `sendChecked` waiter reject）；重投时机 = 下一 settled 边沿 / 外部 flush / 新 send，内核零自动重试（ADR-0122）。
- **deferred**：port 返回 `{accepted:false, deferred}`（设计内等待）不计首败，条目留队等投递端下一边沿重提。
- **判重收敛一级**：显式 id 命中在途条目即吞；跨重启幂等归 outbox 记录（同 id 幂等替换）。

## 接口

```ts
import {
  createDelivery,
  upsertPending,
  takeStartupPlan,
} from '@zhushanwen/session-delivery'

const handle = createDelivery(port, config)

handle.send({ payload: { kind: 'text', content: 'hello' } }, { id, receiptAnchor: 'marker' })
await handle.sendChecked({ payload: { kind: 'custom', /* … */ } }, { id, receiptAnchor: 'acceptance' })
handle.confirmDelivered(id)          // 送达回执驱动（marker 锚）
handle.confirmDeliveredByProof(id)   // 凭据驱动（details-id 锚）
handle.cancel(id)                    // 撤销（store.ack 持久终局）
handle.edit(id, payload)             // 未交通道条目原位替换
handle.flush(); handle.depth(); handle.dispose()
handle.entriesFull(); handle.projection(); handle.onChange(cb)

// outbox 契约（runtime 侧持久权威）
const next = upsertPending(state, message)
const plan = takeStartupPlan(state, probe) // present→清 / absent→同 id 重发 / unknown→deferred
```

## 磁盘投递记录（disk-store）

`createDiskDeliveryStore` 是 `DeliveryStore` 的磁盘半区实现（JSONL 行族，fs 窄接口注入）。消息域收敛后的服务对象 = 子代理 chat 承诺域写侧 + 旧 `delivery-records/*.jsonl` 目录只读兼容（计数与读取）；用户消息域的持久化走 outbox，不再使用本写路径。配套跨进程契约常量：`DELIVERY_RECORDS_DIRNAME` / `deliveryRecordsFileName` / `countUnsettledRecords`（close 回执 `pending:N` 口径）与只读损坏评估 `assessCorruptLines`。

## 约束

- **同 session 单例 handle**：多 handle 并发投递竞态无保护。runtime 装配层必须以 sessionId 为键做单例注册表；extension 侧同理。
- **subscribeSettled 的退订语义由适配器负责兑现**。pi.on 返回 void 且无 off，适配器需用 disposed 标志包装。
- **port.send settle 契约**：返回 promise 时实现必须 settle——悬挂 promise 会让内核在途防重永久占位。

## 开发

```bash
cd packages/session-delivery
npx vitest run        # 跑测试
npx tsc --noEmit      # 类型检查
```
