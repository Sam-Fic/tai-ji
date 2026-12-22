# workflow 存储域契约（已失效）

状态：已失效（workflow 域重做 next 落地）。旧 workflow 存储实现与按龄留存清扫已删除；现行存储契约 SSOT = `docs/architecture/workflow-domain-redesign.md` §3/§8 与 `packages/subagent-core/src/workflow/persistence/`。

现行要点（定案）：

- 落点：`<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/<runId>.jsonl`（append-only，7 类事件，`seq` 从 1 严格 +1）与同会话 `artifacts/`（spill 产物 `wf-<runId>-<part>.json`）；路径推导单源 = `workflow/persistence/paths.ts`。
- 权限：文件 0600 / 目录 0700；读取前置常规文件校验（拒 FIFO / 设备，防阻塞）。
- spill 完整性：完整 `StepOutcomeEnvelope` 落盘，相对 ref + 内联 sha256（无旁文件）；读取严格校验（拒绝对路径 / `..` / 摘要不符）。
- 无按龄留存（按龄清扫已退役）：run 数据随会话树删除 / 归档回收。
- 锁：`<runLogPath>.lock`（`shared/file-lock.ts` 目录锁协议，零超时零等待，拿不到立即 `lock_held`）。
