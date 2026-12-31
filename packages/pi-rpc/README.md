# @zhushanwen/pi-rpc

pi 进程 RPC 公共层——pi 子进程的 argv 构造、NDJSON 分帧、命令帧组装与杀链单源。从 runtime rpc-client 与旧 pi-subagent-cli（已退役）的同型实现收敛而来；pi-subagent-cli 退役后，subagent 派发链整体并入 `@zhushanwen/subagent-core` 的进程内 runner（D1）。

当前消费者：

- `@taiji/runtime`（主 agent rpc-client：主会话 pi 生命周期）
- `@zhushanwen/subagent-core`（task pi 子进程 runner：spawn/分帧/写入原语/杀链）
- `@taiji/shared`（`buildOutboundChildEnv` 底层白名单构建器经注入复用，见刻意不统一 #7）

## 五模块

| 模块 | 内容 | 提取来源 |
|---|---|---|
| `spawn-args` | pi argv 构造器：`buildPiMainAgentArgs`（主 agent 模板）/ `buildPiSubagentSpawnArgs`（task pi 模板）+ 共享分段原语（skill/extension/tools/mirror）。参数化差异点：session 定位 none/dir+file、thinking 传递 flag/模型后缀、mirror 规则 | runtime `buildPiArgs` ∪ 旧 pi-subagent-cli `buildSpawnArgs` |
| `frame` | `attachLfOnlyLineReader`（LF-only 行分帧，U+2028/U+2029 不拆帧）+ `createPendingRegistry`（pending 表 + 超时分级 FAST/CMD/SLOW + 迟到响应丢弃）+ `createEarlyFrameBuffer`（早期帧缓冲）+ `tryWriteStdinLine`/`isBrokenPipeError`（裸写原语） | runtime rpc-client / 旧 pi-subagent-cli stdin-writer |
| `commands` | prompt（含 streamingBehavior 语义）/ steer / followUp / abort / get_state / switch_session / extension_ui_response 帧组装（params 形态 + 完整帧形态两层） | runtime rpc-client 高层 API；task pi stdin-writer |
| `kill-chain` | `killPiProcess`：已退前置短路（K2 幂等零信号）+ SIGKILL 直杀（不等收尸）+ 三值完成判别（resolve `KillOutcome`：signal-delivered / already-dead）；失败（进程仍活）reject `KillSignalError`（permission-denied / undetermined，errno 判别 + 三态探针复核；EINVAL 编程错误冒出不进分型）。终止对象 = task pi 进程（单 pid）——spawn 契约 `detached:false`（见 subagent-core process/spawn.ts 硬编码禁项），无进程组可杀；宿主退出靠 stdin EOF 自退，孙进程不连坐收割 | runtime RpcClient.kill() + 旧 pi-subagent-cli killChild |
| `env` | `buildPiOutboundEnv`：extras 过滤 + `TAIJI_AGENT_EXT_LOG` 恒注入 + `PI_CODING_AGENT_DIR` 隔离；底层白名单构建器经 DI 注入 | runtime rpc-client buildPiOutboundEnv |

## 刻意不统一的清单（防「顺手统一」）

以下差异是**真差异**（消费方不同 / 迁移契约），不是遗漏，禁止单侧「补齐」到另一侧：

1. **busy 判定位置**（设计 K8）：主 agent 前置预检（GUI 要用户可见反馈 + renderer defer 队列）vs task pi 后置交 pi 裁决（agent 驱动不阻塞）。本包不提供预检，只提供 `classifyPromptRejection` 同精神的共享判读词汇（`StreamingBehavior`）。
2. **投递策略**：排队/重试归消费方注入（GUI 不排队直拒、task pi 侧由 runner 自身编排），本包不含投递内核。
3. **裸写错误策略**：runtime `sendRaw` 吞错（UI 响应 fire-and-forget，无恢复路径）vs subagent-core `writeStdinLine` 对 EPIPE throw（驱动冷恢复路径）。本包只提供 `tryWriteStdinLine` 原语 + `isBrokenPipeError` 判别单源，策略归消费方。
4. **argv 编排顺序**：主 agent 与 task pi 模板的 flag 顺序不同（`buildPiMainAgentArgs` 的 skill/extension 在 tools 段前、基座 flag 前置；`buildPiSubagentSpawnArgs` 的 skill 在 tools 段后、mirror 段末尾）。pi 的 commander 解析对顺序无语义；保留两模板现状是「行为等价提取」迁移契约（快照测试锚定两侧输出与切换前逐字节一致），不是待清理债。
5. **stdout 行分帧双源现状**：runtime 侧用本包 `attachLfOnlyLineReader`（StringDecoder + 剥 `\r` + 尾行 flush）；subagent-core runner 的 stdout pump 用自有 `pumpNdjsonLines`（`src/execution/pi/process/spawn.ts`，与引擎中立分帧同语义）。两者正常路径行为一致（pi 输出恒 `\n` 定界），不强行合并。
6. **pi 杀链分层**：pi 进程杀链单源在本包 `killPiProcess`（SIGKILL 直杀 + 已退零信号短路 + 不等收尸的 settle 语义 + 三值完成判别）——runtime rpc-client 与 subagent-core runner（runner-port cancel / spawn-runner killChild / active-children dispose）双侧消费。subagent-core 内另有一份同步版 `killChain`（`src/execution/pi/process/kill-chain.ts`，SIGTERM+SIGKILL 背靠背 + terminated/killed 判别返回值），服务 spawn abort listener 的同步杀链路径——两链失败语义不同（pi-rpc 版失败 reject `KillSignalError`，core 内同步版 safeKill 吞错为尽力而为 + 日志），是对「pi 宿主主连接」与「task pi 子进程同步杀链」两个业务含义域的分别建模，非双轨。
7. **`buildOutboundChildEnv` 底层双 SSOT**：`@taiji/shared`（runtime 消费）与 subagent-core（`src/execution/pi/process/env.ts`，pi 宿主内 runner 自包含、不依赖宿主专属包）各一份，本包不复刻第三份——经注入复用。

## 单侧消费的命令（防误认为双侧契约）

- **`switch_session`**：仅主 agent（runtime）消费——task pi 续聊走 spawn 时 `--session` 直续（`buildPiSubagentSpawnArgs`），不运行时切换目标文件。
- **`abort` / `steer` / `followUp`**：当前仅主 agent 消费（task pi 的 busy 投递统一走 `prompt` + `streamingBehavior`）。
- **`prompt` + `streamingBehavior`**：双侧消费（task pi chat 续聊热路径 = V2 决策 3）。

## 测试

```bash
cd packages/pi-rpc && pnpm vitest run
```

快照等价锚定：`src/__tests__/spawn-args.test.ts` 的「快照等价」用例锚定两侧典型参数集的 argv 与切换前实现逐字节一致。
