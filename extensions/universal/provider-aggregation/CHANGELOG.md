# @zhushanwen/pi-provider-aggregation

## 0.4.3

### Patch Changes

- 10005e2974: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.1.0 → @zhushanwen/extension-protocol@3.1.1, @zhushanwen/pi-delivery-port@0.7.1 → @zhushanwen/pi-delivery-port@0.7.2)

## 0.4.2

### Patch Changes

- e606d75e52: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@3.0.0 → @zhushanwen/extension-protocol@3.1.0, @zhushanwen/pi-delivery-port@0.7.0 → @zhushanwen/pi-delivery-port@0.7.1)

## 0.4.1

### Patch Changes

- a4ddf23092: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@2.0.0 → @zhushanwen/extension-protocol@3.0.0, @zhushanwen/pi-extension-logger@0.7.3 → @zhushanwen/pi-extension-logger@0.8.0, @zhushanwen/pi-delivery-port@0.6.0 → @zhushanwen/pi-delivery-port@0.7.0, @zhushanwen/subagent-engine-sdk@0.17.0 → @zhushanwen/subagent-engine-sdk@0.18.0)

## 0.4.0

### Minor Changes

- a5be546086: `/quota-wait` 命令与 `quota_wait_arm` 工具的参数解析：判据对齐消息身份标记形态：接受裸小写 uuid 与 legacy `u-<uuid>`（大小写归一），其余参数文法不变。

## 0.3.2

### Patch Changes

- da666f63d7: chore: republish under npm trusted publisher (OIDC provenance verification)

## 0.3.1

### Patch Changes

- 512cfc8e81: chore: republish under npm trusted publisher (OIDC) to validate the publishing setup

## 0.3.0

### Minor Changes

- ff2ac33ae: Add quota watch: a `/quota-wait [<provider-id>] [<until>]` command and a model-callable `quota_wait_arm` tool that arm a detached subprocess running the bundled quota-watch CLI product (built from this repo's declarative engine, no external skill-directory dependency). The CLI polls the provider quota until the 5-hour window resets, quota recovers early, or an explicit deadline passes, then the extension delivers a wake-up message back to the arming session through the delivery port, the sole outlet for result notifications (C-ext-19): when the port is absent or the delivery is rejected, nothing is sent directly — the result is left undelivered for reconcile redelivery across the session_start / agent_settled / input lifecycle edges (idempotency-key deduplicated, an extension-log warn records the miss). Session-start reconcile redelivers results the host missed, `/quota-wait stop` cancels with pid start-time identity verification, one watch slot per session. Route evaluation injects a non-display arm hint into model context when quota conditions block an endpoint (edge-deduplicated), and appends a `/quota-wait` pointer to the no-candidate route error. Extension process stays free of timers/pollers/watchers (ADR-0190): all waiting lives in the subprocess, driven by command/tool calls, child exit, stdin-stream end, and session lifecycle edges.

## 0.2.6

### Patch Changes

- 32780386e: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.34.0 → @zhushanwen/extension-protocol@0.35.0)

## 0.2.5

### Patch Changes

- 68771ad47: (no changeset body; patch version bump)

## 0.2.4

### Patch Changes

- df5ae796f: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.32.0 → @zhushanwen/extension-protocol@0.33.0)

## 0.2.3

### Patch Changes

- eed443751: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.31.0 → @zhushanwen/extension-protocol@0.32.0)

## 0.2.2

### Patch Changes

- 81bf59ceb: 模型路由重试语义修订（D6 → 方案 B）：自动重试时透传上一失败端点（不换端点、不复查条件，与直连模型同型），pi 的重试预算真正打到上游；预算用尽后该端点标记 burnt，下一轮请求 failover 到候选端点；账户类错误（401/配额等 pi 不重试的 fail-fast）保持主端点可见，不向候选漂移。修复单端点路由瞬态故障被「上一端点失败且无其他可用端点」掩盖真实上游错误并杀死重试链的问题。

- 81bf59ceb: 路由重试改为「原样重发到上次失败的端点」，让 pi 自身的重试预算真正到达上游端点；只有链内失败次数达到 pi 的 retry.maxRetries 后，才把该端点标记为 burnt 并软避让到下一个候选。账户/凭据类 fail-fast 错误保持主端点选中，避免账户问题被静默转移到备用端点。终局失败从对话历史回溯判定（跳过路由失败消息），连续路由失败也能幂等重推出正确结论。

## 0.2.1

### Patch Changes

- f050b6853: chore: refresh dependency range (triggered by @zhushanwen/extension-protocol@0.29.0 → @zhushanwen/extension-protocol@0.30.0)

## 0.2.0

### Minor Changes

- 20e2d850c: 新增模型聚合路由扩展（新包）：在 providers.json 顶层 routes 域把一个虚拟模型配置为多个供应商端点，pi 每次请求发起前按时间窗 / 额度 / 重试排除规则选出实际发往的物理模型；配置改动无需重启，下一请求即生效。
