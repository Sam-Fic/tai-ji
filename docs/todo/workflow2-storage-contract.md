# workflow2 存储域契约：数据根 / 权限 / 回显脱敏 / spill 完整性 / 留存边界

状态：生效中（2026-12-13；修剪修复波次 W3 登记）。机器可验的部分落在代码里（`packages/subagent-core/src/workflow2/storage/journal-store.ts`、`redact.ts`、`packages/runtime/src/services/session/workflow-retention.ts`），本文件只登记「无法用类型表达、但消费方必须知道」的契约与取舍。

## 1 存储根与重定向

workflow run 的全部持久面落在 `<dataDir>/ext-sessions/<mainSessionId>/workflow/runs/`（journal）与 `.../artifacts/`（溢出产物）。`<dataDir>` 的解析链 = 显式 `dataDir` 参数 → 环境变量 `TAIJI_AGENT_DATA_DIR` → 宿主数据根（`packages/subagent-core/src/execution/assembly/store-base.ts`）。

契约后果（必须按此预期读盘）：

- `TAIJI_AGENT_DATA_DIR` 可把整棵树整体挪走：外部脚本 / 测试 / 探针注入该变量时，journal 与 artifacts 都写到注入目录，**原数据目录里看不到任何新 run**。排障时先确认当前进程的数据根，再判定「run 丢了」。
- 会话树搬迁 / 数据目录改名后，journal 里已记录的 `spillRef` 仍是旧绝对路径 → 溢出步骤的 resume 会 fail-fast（`replay_unavailable`）。搬迁必须连带重写 refs，或按「新 run」重跑。
- 测试与脚本禁止指向真实用户数据目录（`test-guard` 双层防线：注入值自动脱钩 + fs-guard 白名单）。

## 2 权限位取舍（收紧，不跟随 umask）

journal 文件、spill 文件、spill 完整性判据、锁目录内 `owner.json` 一律 `0o600`；`workflow/runs/`、`artifacts/`、锁目录一律 `0o700`。依据：这些文件的内容可含用户凭据（脚本 args、脚本源码、日志、步骤结果），与同仓其他敏感落盘点（`secrets/*.txt`、`auth-storage`）同一档位。

范围限制（按事实登记，不夸大）：本域只收紧自己 `mkdir` 出来的目录（`workflow/runs/`、`artifacts/`，以及当它们不存在时连带创建的上层目录）；已经存在的 `data/`、`ext-sessions/`、`ext-sessions/<sid>/` 由会话树创建方决定权限，本域不改写。spill 的 tmp 文件由 `writeAtomicFileSync` 按调用方 umask 落地（0o644），rename 后立即 chmod 到 0o600——稳态 0o600，窗口 = rename 到 chmod 之间。

## 3 回显面脱敏 vs 磁盘原文（取证源）

- **磁盘 journal / spill 保留原文**：resume 必须逐字重建脚本见过的历史步骤结果（回放保真 I6），写入即不可逆；磁盘同时是排障与审计的唯一取证源。
- **模型/用户可见回显面脱敏**：`statusView` 步骤结果、`workflow_control status` 文本、`workflow-result` 通知正文与 `details`（经 delivery-port 进主会话 JSONL，跨会话持久）、`session_read` 投影。单一实现 = `packages/subagent-core/src/workflow2/storage/redact.ts`（`redactSecrets` 文本 / `redactForEcho` 结构 / `redactRunViewEcho` run 视图投影），覆盖 sk-/PEM/`password=`/代码块/引号/已遮蔽/base64 七形态。
- 接线现状（属实登记）：已接线的只有 spill 的 `preview`（`maybeSpill` 写入前脱敏）。四处模型可见回显面尚未接线（`engine.statusView` 的 `view` / 通知 `content`+`details.resultSummary` / `workflow_control status` 文本 / `session_read` 概览），未接线前仍会回吐原文。
- 禁止在 `JournalWriter.append` 脱敏：一旦写入即不可逆，回放会把 `***REDACTED***` 当成真实历史结果回传给脚本（依据失真 = 静默错误结论）。
- 登记代价（接受的残余风险）：磁盘明文，本机有读权限者可读；回显面漏遮 = 凭据进模型上下文，故脱敏判定方向一律「宁可多遮」。

## 4 spill 完整性判据

每条溢出结果写入时同批落 `<spill 文件>.sha256`（内容 = 该文件字节的 sha256 hex）。存储层唯一读取入口 = `readSpillResult(spillRef[, artifactsDir])`（`engine.ts` 的回放/补投两处接线尚未落地，接线前仍会裸读）：

- 内容与判据不一致 → 硬拒（`stream_corrupted` + 三段式恢复动作），**禁止静默采用**被改写的历史结果；
- 判据缺失 → 硬拒（不可校验的依据同样不采用）；
- spill 路径是 FIFO/socket/设备文件 → 硬拒（`open(O_NONBLOCK)` + `fstat` 前置，不阻塞）。

`spillRef` 当前写作绝对路径（`<dataDir>/ext-sessions/<rootSid>/artifacts/wf-<runId>-<part>.json`）；`resolveSpillRef` 同时接受相对指针（按 artifacts 目录展开），为「会话树整体搬迁」留出单向兼容，切换写侧属契约变更、须同步 api 文档。

## 5 留存与 artifacts 生命周期

终局 run 超过 30 天（锚 = 事件流折叠的 `settlement.settledAt`，不按 mtime）：`<runId>.jsonl` 与 `artifacts/wf-<runId>-*`（含 `.sha256`）**同批回收**。只删 journal 会让溢出产物成无主孤儿（其中可能含凭据原文）且不受任何后续清扫管辖。`running` / `interrupted` 永不按龄清理（journal 与产物都保留）。删除顺序 = 先 journal 后产物：中途崩溃最多留下孤儿产物，不会造成「产物已消失但 journal 仍可回放」的保真损伤。

## 6 读前置（特殊文件）

journal 与 spill 的一切读取都先确认「常规文件」：runs/artifacts 目录里出现同名 FIFO/socket/设备文件时，裸 `readFileSync` 会永久阻塞（无写端），而本仓禁用一切看门狗（ADR-0190），一次挂死即整条控制面（status / 托盘 / 对账 / 留存清扫）不可用。实现 = `open(O_NONBLOCK)` + `fstat(S_ISREG)`，把「stat 后再读」的 TOCTOU 窗口一并消掉。

## 7 锁契约补充（残锁接管）

跨进程锁目录（`<journal>.lock`）的接管判据：属主记录存在且属主已死 → `owner.json` rename CAS 接管；属主记录**缺失**（mkdir 与写记录之间崩溃）→ 以整个锁目录 rename 做 CAS 接管（目录里没有记录 = 无法证明有人持有）；属主记录损坏或属主活着 → 保守 `ELOCKED` 不动。零超时、零时间窗夺锁。
